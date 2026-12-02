import { randomUUID } from "node:crypto";
import { Clock, Context, Effect, Layer, PubSub, Ref, Stream } from "effect";
import { ReceptionStateService } from "../../app/ReceptionStateService.ts";
import { VisitNotifyGate } from "../../app/VisitNotifyGate.ts";
import type { Command, VisitState } from "../../core/visit.ts";
import type { ClientAlert, ClientStateEvent } from "./schemas.ts";
import { millisToIso } from "./isoTime.ts";

export type SsePayload = {
  readonly id: string;
  readonly event: "state" | "alert" | "alert-end";
  readonly data: unknown;
};

type OpenVisit = Extract<VisitState, { readonly _tag: "Waiting" | "Leaving" }>;

const alertOf = (state: OpenVisit, now: number, acknowledgedBy: string | null): ClientAlert => ({
  alertId: state.visitId,
  startedAt: millisToIso(state.startedAt),
  waitSeconds: Math.max(0, Math.floor((now - state.startedAt) / 1_000)),
  reminders: state.remindersSent,
  acknowledgedBy,
});

const openVisit = (state: VisitState): OpenVisit | undefined =>
  state._tag === "Waiting" || state._tag === "Leaving" ? state : undefined;

export class ClientApiEvents extends Context.Service<
  ClientApiEvents,
  {
    readonly publishState: Effect.Effect<void>;
    readonly events: Stream.Stream<SsePayload>;
    readonly onCommand: (command: Command, now: number) => Effect.Effect<void>;
    readonly onDismiss: (visitId: string, by: string, at: number) => Effect.Effect<void>;
    readonly buildStateEvent: Effect.Effect<SsePayload>;
    readonly isOpenAlert: (visitId: string) => Effect.Effect<boolean>;
    readonly recordPress: (key: string) => Effect.Effect<boolean>;
    readonly markAcknowledgedBy: (visitId: string, by: string) => Effect.Effect<void>;
  }
>()("ClientApiEvents") {}

export const ClientApiEventsNoop: Layer.Layer<ClientApiEvents> = Layer.succeed(ClientApiEvents, {
  publishState: Effect.void,
  events: Stream.never,
  onCommand: () => Effect.void,
  onDismiss: () => Effect.void,
  buildStateEvent: Effect.die("client_api_disabled"),
  isOpenAlert: () => Effect.succeed(false),
  recordPress: () => Effect.succeed(false),
  markAcknowledgedBy: () => Effect.void,
});

const clientApiEventsService = Effect.gen(function* () {
  const reception = yield* ReceptionStateService;
  const notifyGate = yield* VisitNotifyGate;
  const runId = randomUUID();
  const counter = yield* Ref.make(0);
  const acknowledgedBy = yield* Ref.make(new Map<string, string>());
  const closedAlerts = yield* Ref.make(new Set<string>());
  const presses = yield* Ref.make(new Set<string>());
  const pubsub = yield* PubSub.unbounded<SsePayload>();

  const nextId = Ref.modify(counter, (n) => [n + 1, n + 1] as const).pipe(
    Effect.map((n) => `${runId}-${n}`),
  );

  const publish = (event: SsePayload["event"], data: unknown) =>
    Effect.gen(function* () {
      const id = yield* nextId;
      yield* PubSub.publish(pubsub, { id, event, data });
    });

  const buildStateEvent: Effect.Effect<SsePayload> = Effect.gen(function* () {
    const snap = yield* reception.current;
    const visit = yield* Ref.get(notifyGate);
    const now = yield* Clock.currentTimeMillis;
    const open = openVisit(visit);
    const ackName =
      open === undefined ? null : ((yield* Ref.get(acknowledgedBy)).get(open.visitId) ?? null);
    const sinceMillis = snap.guestWaitStart ?? now;
    const data: ClientStateEvent = {
      state: snap.state,
      since: millisToIso(sinceMillis),
      alert: open === undefined ? null : alertOf(open, now, ackName),
    };
    const id = yield* nextId;
    return { id, event: "state" as const, data };
  });

  const publishState = Effect.flatMap(buildStateEvent, (payload) =>
    PubSub.publish(pubsub, payload),
  );

  const onCommand = (command: Command, now: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (command._tag === "SendWaitMessage") {
        yield* Ref.update(acknowledgedBy, (items) => {
          const next = new Map(items);
          next.delete(command.visitId);
          return next;
        });
        yield* Ref.update(closedAlerts, (items) => {
          const next = new Set(items);
          next.delete(command.visitId);
          return next;
        });
        const alert: ClientAlert = {
          alertId: command.visitId,
          startedAt: millisToIso(command.startedAt),
          waitSeconds: Math.max(0, Math.floor((now - command.startedAt) / 1_000)),
          reminders: 0,
          acknowledgedBy: null,
        };
        yield* publish("alert", alert);
        yield* publishState;
        return;
      }

      if (command._tag === "SendReminder") {
        const current = openVisit(yield* Ref.get(notifyGate));
        const startedAt =
          current?.visitId === command.visitId
            ? current.startedAt
            : now - command.waitedSeconds * 1_000;
        const alert: ClientAlert = {
          alertId: command.visitId,
          startedAt: millisToIso(startedAt),
          waitSeconds: command.waitedSeconds,
          reminders: command.n,
          acknowledgedBy: (yield* Ref.get(acknowledgedBy)).get(command.visitId) ?? null,
        };
        yield* publish("alert", alert);
        return;
      }

      if (command._tag === "EditMessage") {
        const by =
          command.kind === "coming"
            ? (command.by ?? null)
            : command.kind === "serving"
              ? null
              : null;
        const reason =
          command.kind === "coming"
            ? ("acknowledged" as const)
            : command.kind === "serving"
              ? ("served" as const)
              : command.kind === "left"
                ? ("left" as const)
                : undefined;
        if (reason === undefined) {
          return;
        }
        if (command.kind === "coming" && command.by !== undefined) {
          yield* Ref.update(acknowledgedBy, (items) =>
            new Map(items).set(command.visitId, command.by ?? ""),
          );
        }
        yield* Ref.update(closedAlerts, (items) => new Set(items).add(command.visitId));
        yield* publish("alert-end", {
          alertId: command.visitId,
          reason,
          by,
          at: millisToIso(now),
        });
        yield* publishState;
      }
    });

  const onDismiss = (visitId: string, by: string, at: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Ref.update(acknowledgedBy, (items) => new Map(items).set(visitId, by));
      yield* Ref.update(closedAlerts, (items) => new Set(items).add(visitId));
      yield* publish("alert-end", {
        alertId: visitId,
        reason: "dismissed",
        by,
        at: millisToIso(at),
      });
      yield* publishState;
    });

  const isOpenAlert = (visitId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if ((yield* Ref.get(closedAlerts)).has(visitId)) {
        return false;
      }
      const visit = yield* Ref.get(notifyGate);
      const open = openVisit(visit);
      return open !== undefined && open.visitId === visitId;
    });

  const recordPress = (key: string): Effect.Effect<boolean> =>
    Ref.modify(presses, (items) => {
      if (items.has(key)) {
        return [false, items] as const;
      }
      const next = new Set(items);
      next.add(key);
      return [true, next] as const;
    });

  const markAcknowledgedBy = (visitId: string, by: string): Effect.Effect<void> =>
    Ref.update(acknowledgedBy, (items) => new Map(items).set(visitId, by));

  return {
    publishState,
    events: Stream.fromPubSub(pubsub),
    onCommand,
    onDismiss,
    buildStateEvent,
    isOpenAlert,
    recordPress,
    markAcknowledgedBy,
  };
});

export const ClientApiEventsLive: Layer.Layer<
  ClientApiEvents,
  never,
  ReceptionStateService | VisitNotifyGate
> = Layer.effect(ClientApiEvents, clientApiEventsService);
