import { Clock, Context, Effect, Layer, Option, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { decideAlertOutcome, type OutcomeEvent } from "../core/alertOutcome.ts";
import {
  alertStartFromId,
  defaultOutcomeWeightCurve,
  type FeedbackAction,
  type FeedbackOutcome,
  type StoredFeedback,
} from "../core/feedback.ts";
import { LabelStore } from "../label/LabelStore.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";
import type { ZoneChangeEvent } from "./ReceptionStateService.ts";
import { AlertFrames } from "./AlertFrames.ts";
import { VisitNotifyGate } from "./VisitNotifyGate.ts";

type OpenOutcome = {
  readonly alertId: string;
  readonly alertStartAt: number;
  readonly eventsRef: Ref.Ref<Array<OutcomeEvent>>;
};

const outcomeRecord = (
  alertId: string,
  frameIds: ReadonlyArray<string>,
  at: number,
  outcome: FeedbackOutcome,
  staffArrivalSeconds: number | undefined,
  outcomeWeight: number | undefined,
): StoredFeedback => ({
  alertId,
  frameIds: [...frameIds],
  action: "outcome",
  source: "human_implicit",
  channel: "service",
  by: "service",
  at,
  outcome,
  ...(staffArrivalSeconds === undefined ? {} : { staffArrivalSeconds }),
  ...(outcomeWeight === undefined ? {} : { outcomeWeight }),
});

export class AlertOutcomeService extends Context.Service<
  AlertOutcomeService,
  {
    readonly noteExplicit: (
      alertId: string,
      action: Exclude<FeedbackAction, "outcome">,
    ) => Effect.Effect<void>;
  }
>()("AlertOutcomeService") {}

export const AlertOutcomeServiceLive: Layer.Layer<
  AlertOutcomeService,
  never,
  SettingsConfig | LabelStore | AlertFrames | ReceptionStateService | VisitNotifyGate
> = Layer.effect(
  AlertOutcomeService,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const labelStore = yield* LabelStore;
    const alertFrames = yield* AlertFrames;
    const reception = yield* ReceptionStateService;
    const visitGate = yield* VisitNotifyGate;
    const openRef = yield* Ref.make<Option.Option<OpenOutcome>>(Option.none());
    const windowMs = (settings.outcomeWindowSeconds ?? 300) * 1_000;
    const weightCurve = {
      ...defaultOutcomeWeightCurve(settings.outcomeWindowSeconds ?? 300),
      fullSeconds: settings.outcomeWeightFullSeconds ?? 60,
      minWeight: settings.outcomeWeightMin ?? 0.2,
    };

    const pushEvent = (open: OpenOutcome, event: OutcomeEvent) =>
      Ref.update(open.eventsRef, (events) => [...events, event]);

    const finalize = (alertId: string, eventsRef: Ref.Ref<Array<OutcomeEvent>>) =>
      Effect.gen(function* () {
        const alertStartAt = alertStartFromId(alertId);
        if (alertStartAt === undefined) {
          return;
        }
        const events = yield* Ref.get(eventsRef);
        const frameIds = yield* alertFrames.takeFrameIds(alertId);
        const at = yield* Clock.currentTimeMillis;
        const decision = decideAlertOutcome({
          alertStartAt,
          windowMs,
          weightCurve,
          events: [...events, { kind: "window_end", at: alertStartAt + windowMs }],
        });
        if (decision.tag === "pending" || decision.tag === "skipped") {
          yield* alertFrames.clear(alertId);
          return;
        }
        if (decision.tag === "useful") {
          yield* labelStore.saveFeedback(
            outcomeRecord(
              alertId,
              frameIds,
              at,
              "useful",
              decision.staffArrivalSeconds,
              decision.weight,
            ),
          );
          for (const frameId of frameIds) {
            yield* labelStore.saveHuman({
              frameId,
              zone: "guest",
              verdict: "correct",
              persons: 1,
              by: "service",
              source: "human_implicit",
              channel: "service",
              at,
            });
          }
        } else {
          const outcome: FeedbackOutcome = decision.tag === "missed" ? "missed" : "unknown";
          yield* labelStore.saveFeedback(
            outcomeRecord(alertId, frameIds, at, outcome, undefined, undefined),
          );
        }
        yield* alertFrames.clear(alertId);
      });

    const shouldClose = (alertStartAt: number, events: ReadonlyArray<OutcomeEvent>) => {
      const decision = decideAlertOutcome({
        alertStartAt,
        windowMs,
        weightCurve,
        events,
      });
      return decision.tag === "useful" || decision.tag === "missed" || decision.tag === "skipped";
    };

    const closeOpen = (extra?: OutcomeEvent) =>
      Effect.gen(function* () {
        const open = yield* Ref.get(openRef);
        if (Option.isNone(open)) {
          return;
        }
        if (extra !== undefined) {
          yield* pushEvent(open.value, extra);
        }
        yield* finalize(open.value.alertId, open.value.eventsRef);
        yield* Ref.set(openRef, Option.none());
      });

    const startForAlert = (alertId: string) =>
      Effect.gen(function* () {
        yield* closeOpen();
        const alertStartAt = alertStartFromId(alertId);
        if (alertStartAt === undefined) {
          return;
        }
        const eventsRef = yield* Ref.make<Array<OutcomeEvent>>([]);
        yield* Ref.set(openRef, Option.some({ alertId, alertStartAt, eventsRef }));
      });

    const onChange = (change: ZoneChangeEvent) =>
      Effect.gen(function* () {
        const open = yield* Ref.get(openRef);
        if (Option.isNone(open)) {
          return;
        }
        const snapshot = yield* reception.current;
        yield* pushEvent(open.value, {
          kind: "occupancy",
          at: change.at,
          guest: snapshot.guest,
          staff: snapshot.staff,
        });
        yield* pushEvent(open.value, { kind: "state", at: change.at, state: change.state });
        const events = yield* Ref.get(open.value.eventsRef);
        const now = yield* Clock.currentTimeMillis;
        if (shouldClose(open.value.alertStartAt, events)) {
          yield* closeOpen();
          return;
        }
        if (now >= open.value.alertStartAt + windowMs) {
          yield* closeOpen();
        }
      });

    yield* Stream.runForEach(reception.changes, onChange).pipe(Effect.forkChild);

    yield* Effect.forever(
      Effect.gen(function* () {
        const state = yield* Ref.get(visitGate);
        const alertId =
          state._tag === "Waiting" || state._tag === "Leaving" ? state.visitId : undefined;
        const open = yield* Ref.get(openRef);
        if (alertId !== undefined && Option.isNone(open)) {
          yield* startForAlert(alertId);
        }
        if (alertId === undefined && Option.isSome(open)) {
          yield* closeOpen();
        }
        const now = yield* Clock.currentTimeMillis;
        if (Option.isSome(open) && now >= open.value.alertStartAt + windowMs) {
          yield* closeOpen();
        }
        yield* Effect.sleep("250 millis");
      }),
    ).pipe(Effect.forkChild);

    const noteExplicit = (alertId: string, action: Exclude<FeedbackAction, "outcome">) =>
      Effect.gen(function* () {
        const open = yield* Ref.get(openRef);
        if (Option.isNone(open) || open.value.alertId !== alertId) {
          return;
        }
        const at = yield* Clock.currentTimeMillis;
        yield* pushEvent(open.value, { kind: "explicit", at, action });
        const events = yield* Ref.get(open.value.eventsRef);
        if (shouldClose(open.value.alertStartAt, events)) {
          yield* closeOpen();
        }
      });

    return { noteExplicit };
  }),
);

export const AlertOutcomeServiceNoop: Layer.Layer<AlertOutcomeService> = Layer.succeed(
  AlertOutcomeService,
  { noteExplicit: () => Effect.void },
);
