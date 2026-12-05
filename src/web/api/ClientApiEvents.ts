import { randomUUID } from "node:crypto";
import { Clock, Context, Effect, Layer, PubSub, Ref, Stream } from "effect";
import { ReceptionStateService } from "../../app/ReceptionStateService.ts";
import { VisitNotifyGate } from "../../app/VisitNotifyGate.ts";
import type { Command } from "../../core/visit.ts";
import type { ClientAlert, ClientAlertEnd, ClientStateEvent, FeedbackBody } from "./schemas.ts";

export type SsePayload = {
  readonly id: string;
  readonly event: "state" | "alert" | "alert-end";
  readonly data: ClientStateEvent | ClientAlert | ClientAlertEnd;
};

// `accepted`: the first press. `duplicate`: the same press again. `closed`: unknown or ended alert.
export type PressResult = "accepted" | "duplicate" | "closed";

// The service keeps only the latest alert. One visit is open at a time.
type AlertRecord = {
  readonly alertId: string;
  readonly startedAt: number;
  readonly reminders: number;
  readonly acknowledgedBy: string | null;
  readonly ended: boolean;
  readonly presses: ReadonlySet<string>;
};

const endReasons = {
  coming: "acknowledged",
  false_alarm: "dismissed",
  camera_unavailable: undefined,
} as const;

const eventReplyEnd = {
  staff_came: "served",
  guest_left: "left",
} as const;

const iso = (millis: number): string => new Date(millis).toISOString();

const alertOf = (record: AlertRecord, now: number): ClientAlert => ({
  alertId: record.alertId,
  startedAt: iso(record.startedAt),
  waitSeconds: Math.max(0, Math.floor((now - record.startedAt) / 1_000)),
  reminders: record.reminders,
  acknowledgedBy: record.acknowledgedBy,
});

export class ClientApiEvents extends Context.Service<
  ClientApiEvents,
  {
    // One `state` event first, then the live events.
    readonly subscribe: Stream.Stream<SsePayload>;
    readonly publishState: Effect.Effect<void>;
    readonly onCommand: (command: Command, now: number) => Effect.Effect<void>;
    // A `not_important` or `false_alert` press also ends the alert.
    readonly press: (alertId: string, body: FeedbackBody) => Effect.Effect<PressResult>;
  }
>()("ClientApiEvents") {}

export const ClientApiEventsLive: Layer.Layer<
  ClientApiEvents,
  never,
  ReceptionStateService | VisitNotifyGate
> = Layer.effect(
  ClientApiEvents,
  Effect.gen(function* () {
    const reception = yield* ReceptionStateService;
    const visit = yield* VisitNotifyGate;
    const runId = randomUUID();
    const counter = yield* Ref.make(0);
    const latest = yield* Ref.make<AlertRecord | undefined>(undefined);
    const pubsub = yield* PubSub.unbounded<SsePayload>();

    const payload = (event: SsePayload["event"], data: SsePayload["data"]) =>
      Effect.map(
        Ref.updateAndGet(counter, (n) => n + 1),
        (n): SsePayload => ({ id: `${runId}-${n}`, event, data }),
      );

    const publish = (event: SsePayload["event"], data: SsePayload["data"]) =>
      Effect.flatMap(payload(event, data), (item) => PubSub.publish(pubsub, item));

    // The alert is in the state until its visit ends.
    const openAlert = Effect.gen(function* () {
      const record = yield* Ref.get(latest);
      const state = yield* Ref.get(visit);
      const open =
        (state._tag === "Waiting" || state._tag === "Leaving") && state.visitId === record?.alertId;
      return open ? record : undefined;
    });

    // Each zone change changes the state. Thus the last change gives `since`.
    const stateEvent = Effect.gen(function* () {
      const snapshot = yield* reception.current;
      const now = yield* Clock.currentTimeMillis;
      const record = yield* openAlert;
      return yield* payload("state", {
        state: snapshot.state,
        since: iso(snapshot.recentChanges.at(-1)?.at ?? now),
        alert: record === undefined ? null : alertOf(record, now),
      });
    });

    const publishState = Effect.flatMap(stateEvent, (item) => PubSub.publish(pubsub, item));

    const endAlert = (
      alertId: string,
      reason: ClientAlertEnd["reason"],
      by: string | null,
      at: number,
    ) =>
      Effect.gen(function* () {
        yield* Ref.update(latest, (record) =>
          record?.alertId === alertId
            ? { ...record, ended: true, acknowledgedBy: by ?? record.acknowledgedBy }
            : record,
        );
        yield* publish("alert-end", { alertId, reason, by, at: iso(at) });
        yield* publishState;
      });

    const onCommand = (command: Command, now: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (command._tag) {
          case "SendWaitMessage": {
            const record: AlertRecord = {
              alertId: command.visitId,
              startedAt: command.startedAt,
              reminders: 0,
              acknowledgedBy: null,
              ended: false,
              presses: new Set(),
            };
            yield* Ref.set(latest, record);
            yield* publish("alert", alertOf(record, now));
            yield* publishState;
            return;
          }
          case "SendReminder": {
            const record = yield* Ref.updateAndGet(latest, (item) =>
              item?.alertId === command.visitId ? { ...item, reminders: command.n } : item,
            );
            if (record?.alertId === command.visitId) {
              yield* publish("alert", alertOf(record, now));
            }
            return;
          }
          case "EditMessage": {
            const reason = endReasons[command.kind];
            if (reason !== undefined) {
              const by = command.kind === "coming" ? (command.by ?? null) : null;
              yield* endAlert(command.visitId, reason, by, now);
            }
            return;
          }
          case "SendEventReply": {
            const reason = eventReplyEnd[command.kind];
            yield* endAlert(command.visitId, reason, null, command.atMillis);
          }
        }
      });

    const press = (alertId: string, body: FeedbackBody): Effect.Effect<PressResult> =>
      Effect.gen(function* () {
        const key = `${body.action}\0${body.client}\0${body.at}`;
        const result = yield* Ref.modify(
          latest,
          (record): [PressResult, AlertRecord | undefined] => {
            if (record?.alertId !== alertId) {
              return ["closed", record];
            }
            if (record.presses.has(key)) {
              return ["duplicate", record];
            }
            if (record.ended) {
              return ["closed", record];
            }
            return ["accepted", { ...record, presses: new Set(record.presses).add(key) }];
          },
        );
        if (result === "accepted" && body.action !== "coming") {
          yield* endAlert(alertId, "dismissed", body.client, Date.parse(body.at));
        }
        return result;
      });

    // Subscribe before the first `state` event. Thus no event between them is lost.
    const subscribe = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(pubsub);
        const first = yield* stateEvent;
        return Stream.concat(Stream.make(first), Stream.fromSubscription(subscription));
      }),
    );

    return { subscribe, publishState, onCommand, press };
  }),
);
