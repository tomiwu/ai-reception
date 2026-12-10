import { Clock, Context, Effect, Layer, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  decideAlertOutcome,
  type ExplicitAction,
  type OutcomeDecision,
  type OutcomeEvent,
} from "../core/alertOutcome.ts";
import { LabelStore } from "../label/LabelStore.ts";
import { AlertFrames } from "./AlertFrames.ts";
import { ReceptionStateService, type ZoneChangeEvent } from "./ReceptionStateService.ts";

type OpenAlert = {
  readonly alertId: string;
  readonly alertStartAt: number;
  readonly events: ReadonlyArray<OutcomeEvent>;
};

// The implicit outcome of the last alert (R25). One outcome for each alert.
export class AlertOutcomeService extends Context.Service<
  AlertOutcomeService,
  {
    readonly start: (alertId: string, waitSinceAt: number, alertAt: number) => Effect.Effect<void>;
    readonly noteExplicit: (alertId: string, action: ExplicitAction) => Effect.Effect<void>;
    readonly noteVisitGone: (alertId: string) => Effect.Effect<void>;
  }
>()("AlertOutcomeService") {}

const eventsOf = ({ at, state }: ZoneChangeEvent): ReadonlyArray<OutcomeEvent> => [
  {
    kind: "occupancy",
    at,
    guest: state === "GUEST_WAITING" || state === "SERVING",
    staff: state === "STAFF_ONLY" || state === "SERVING",
  },
  { kind: "state", at, state },
];

export const AlertOutcomeServiceLive: Layer.Layer<
  AlertOutcomeService,
  never,
  SettingsConfig | LabelStore | AlertFrames | ReceptionStateService
> = Layer.effect(
  AlertOutcomeService,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const labelStore = yield* LabelStore;
    const alertFrames = yield* AlertFrames;
    const reception = yield* ReceptionStateService;
    const scope = yield* Effect.scope;
    const windowSeconds = settings.outcomeWindowSeconds ?? 300;
    const windowMs = windowSeconds * 1_000;
    const weightCurve = {
      windowSeconds,
      fullSeconds: settings.outcomeWeightFullSeconds ?? 60,
      minWeight: settings.outcomeWeightMin ?? 0.2,
    };
    const openRef = yield* Ref.make<OpenAlert | undefined>(undefined);

    const save = (alertId: string, decision: OutcomeDecision) =>
      Effect.gen(function* () {
        if (decision.tag === "pending" || decision.tag === "skipped") {
          return;
        }
        const frameIds = yield* alertFrames.frameIds(alertId);
        const at = yield* Clock.currentTimeMillis;
        yield* labelStore.saveFeedback({
          alertId,
          frameIds,
          action: "outcome",
          source: "human_implicit",
          channel: "service",
          by: "service",
          at,
          outcome: decision.tag,
          ...(decision.tag === "useful"
            ? { staffArrivalSeconds: decision.staffArrivalSeconds, outcomeWeight: decision.weight }
            : {}),
        });
        if (decision.tag !== "useful") {
          return;
        }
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
      });

    // Adds events to the open alert. The first final decision closes the alert.
    const add = (events: ReadonlyArray<OutcomeEvent>, alertId?: string) =>
      Effect.gen(function* () {
        const closed = yield* Ref.modify(
          openRef,
          (
            open,
          ): readonly [readonly [string, OutcomeDecision] | undefined, OpenAlert | undefined] => {
            if (open === undefined || (alertId !== undefined && alertId !== open.alertId)) {
              return [undefined, open];
            }
            const next = { ...open, events: [...open.events, ...events] };
            const decision = decideAlertOutcome({
              alertStartAt: open.alertStartAt,
              windowMs,
              weightCurve,
              events: next.events,
            });
            return decision.tag === "pending"
              ? [undefined, next]
              : [[open.alertId, decision], undefined];
          },
        );
        if (closed !== undefined) {
          yield* save(...closed);
        }
      });

    yield* Stream.runForEach(reception.changes, (change) => add(eventsOf(change))).pipe(
      Effect.forkScoped,
    );

    const start = (alertId: string, waitSinceAt: number, alertAt: number) =>
      Effect.gen(function* () {
        yield* alertFrames.markAlert(alertId, waitSinceAt, alertAt);
        // A new alert ends the window of the last alert.
        const last = yield* Ref.getAndSet(openRef, { alertId, alertStartAt: alertAt, events: [] });
        if (last !== undefined) {
          yield* save(last.alertId, { tag: "unknown" });
        }
        const now = yield* Clock.currentTimeMillis;
        const windowEnd = alertAt + windowMs;
        yield* Effect.sleep(Math.max(0, windowEnd - now)).pipe(
          Effect.andThen(add([{ kind: "window_end", at: windowEnd }], alertId)),
          Effect.forkIn(scope),
        );
      });

    const noteExplicit = (alertId: string, action: ExplicitAction) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) =>
        add([{ kind: "explicit", at, action }], alertId),
      );

    const noteVisitGone = (alertId: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) => add([{ kind: "visit_gone", at }], alertId));

    return { start, noteExplicit, noteVisitGone };
  }),
);

export const AlertOutcomeServiceNoop: Layer.Layer<AlertOutcomeService> = Layer.succeed(
  AlertOutcomeService,
  { start: () => Effect.void, noteExplicit: () => Effect.void, noteVisitGone: () => Effect.void },
);
