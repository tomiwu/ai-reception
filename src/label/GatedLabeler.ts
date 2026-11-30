import { Clock, Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../config/Config.js";
import { decide, emptyGateState, remember } from "../core/motionGate.js";
import { emptyRateLimitState, tryTake } from "../core/rateLimit.js";
import type { ZoneCrop } from "../frames/ImageOps.js";
import { Labeler, type LabelerError, type ZoneLabel } from "./Labeler.js";

export type GatedZoneLabel = ZoneLabel & { readonly reused: boolean };

type GatedState = {
  readonly gate: ReturnType<typeof emptyGateState>;
  readonly rateLimit: ReturnType<typeof emptyRateLimitState>;
  readonly lastLabels: ReadonlyArray<ZoneLabel> | undefined;
  readonly lastLabelsAt: number | undefined;
  readonly lastRateLimitWarnAt: number | undefined;
};

const emptyState = (): GatedState => ({
  gate: emptyGateState(),
  rateLimit: emptyRateLimitState(),
  lastLabels: undefined,
  lastLabelsAt: undefined,
  lastRateLimitWarnAt: undefined,
});

const withReused = (
  labels: ReadonlyArray<ZoneLabel>,
  reused: boolean,
): ReadonlyArray<GatedZoneLabel> => labels.map((label) => ({ ...label, reused }));

const maxAgeMs = (seconds: number): number => seconds * 1_000;

const warnRateLimitedOncePerMinute = (state: GatedState, now: number): Effect.Effect<GatedState> =>
  Effect.gen(function* () {
    const lastWarn = state.lastRateLimitWarnAt;
    if (lastWarn !== undefined && now - lastWarn < 60_000) {
      return state;
    }
    yield* Effect.logWarning({ event: "label_rate_limited" });
    return { ...state, lastRateLimitWarnAt: now };
  });

export class GatedLabeler extends Context.Service<
  GatedLabeler,
  {
    readonly label: (
      crops: ReadonlyArray<ZoneCrop>,
    ) => Effect.Effect<ReadonlyArray<GatedZoneLabel>, LabelerError>;
  }
>()("GatedLabeler") {}

export const makeGatedLabeler = () =>
  Layer.effect(
    GatedLabeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const inner = yield* Labeler;
      const stateRef = yield* Ref.make(emptyState());

      const motionThreshold = settings.motionThreshold ?? 6;
      const maxLabelAgeSeconds = settings.maxLabelAgeSeconds ?? 60;
      const llmMaxCallsPerMinute = settings.llmMaxCallsPerMinute ?? 12;
      const gateSettings = { motionThreshold, maxLabelAgeSeconds };

      const label = (
        crops: ReadonlyArray<ZoneCrop>,
      ): Effect.Effect<ReadonlyArray<GatedZoneLabel>, LabelerError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const snapshot = yield* Ref.get(stateRef);
          const gateChoice = decide(snapshot.gate, crops, now, gateSettings);

          if (!gateChoice.call) {
            if (snapshot.lastLabels === undefined) {
              return yield* Effect.die("GatedLabeler: no labels for unchanged gate");
            }
            return withReused(snapshot.lastLabels, true);
          }

          const rateResult = tryTake(snapshot.rateLimit, now, llmMaxCallsPerMinute);
          let nextState: GatedState = { ...snapshot, rateLimit: rateResult.state };

          if (!rateResult.allowed) {
            if (snapshot.lastLabels === undefined) {
              return yield* Effect.die("GatedLabeler: no labels when rate limited");
            }
            nextState = yield* warnRateLimitedOncePerMinute(nextState, now);
            yield* Ref.set(stateRef, nextState);
            return withReused(snapshot.lastLabels, true);
          }

          const callResult = yield* inner.label(crops).pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.gen(function* () {
                  const current = yield* Ref.get(stateRef);
                  const labels = current.lastLabels;
                  const labeledAt = current.lastLabelsAt;
                  if (
                    labels !== undefined &&
                    labeledAt !== undefined &&
                    now - labeledAt <= maxAgeMs(maxLabelAgeSeconds)
                  ) {
                    yield* Ref.set(stateRef, nextState);
                    return withReused(labels, true);
                  }
                  yield* Ref.set(stateRef, nextState);
                  return yield* Effect.fail(error);
                }),
              onSuccess: (labels) =>
                Effect.gen(function* () {
                  const remembered = remember(snapshot.gate, crops, now);
                  yield* Ref.set(stateRef, {
                    ...nextState,
                    gate: remembered,
                    lastLabels: labels,
                    lastLabelsAt: now,
                  });
                  return withReused(labels, false);
                }),
            }),
          );

          return callResult;
        });

      return { label };
    }),
  );

export const GatedLabelerLive = makeGatedLabeler();
