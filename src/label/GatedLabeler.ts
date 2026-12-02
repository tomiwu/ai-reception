import { Clock, Context, Effect, Layer, Ref, Semaphore } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  decide,
  emptyGateState,
  type GateDecisionReason,
  type GateState,
  remember,
} from "../core/motionGate.ts";
import {
  decidePersonFilter,
  trimLlmCallTimes,
  type PersonFilterDecision,
} from "../core/personFilter.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../core/rateLimit.ts";
import { configuredZones } from "../core/zones.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import { Labeler, type LabelerError, LabelerRateLimited, type ZoneLabel } from "./Labeler.ts";
import { PersonDetector } from "./PersonDetector.ts";

export type LabelProvenance = "llm" | "person_filter";

export type GatedZoneLabel = ZoneLabel & {
  readonly reused: boolean;
  readonly source?: LabelProvenance;
};

export type GatedLabelOutcome = {
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly gate: { readonly reason: GateDecisionReason };
  readonly filter?: {
    readonly decision: PersonFilterDecision;
    readonly periodicSample: boolean;
  };
};

export type GatedLabelInput = {
  readonly frameJpeg: Uint8Array;
  readonly crops: ReadonlyArray<ZoneCrop>;
};

type GatedState = {
  readonly gate: GateState;
  readonly rateLimit: RateLimitState;
  readonly last: { readonly labels: ReadonlyArray<ZoneLabel>; readonly at: number } | undefined;
  readonly lastRateLimitWarnAt: number | undefined;
  readonly lastDetectorWarnAt: number | undefined;
  readonly lastRealLlmAt: number | undefined;
  readonly llmCallTimes: ReadonlyArray<number>;
};

const WARN_INTERVAL_MS = 60_000;

const withReused = (
  labels: ReadonlyArray<ZoneLabel>,
  reused: boolean,
  source?: LabelProvenance,
): ReadonlyArray<GatedZoneLabel> =>
  labels.map((label) => ({ ...label, reused, ...(source === undefined ? {} : { source }) }));

const skipEmptyLabels = (
  crops: ReadonlyArray<ZoneCrop>,
  model: string,
  at: number,
): ReadonlyArray<GatedZoneLabel> =>
  crops.map((crop) => ({
    zone: crop.zone,
    persons: 0,
    confidence: 1,
    model,
    at,
    reused: false,
    source: "person_filter" as const,
  }));

export class GatedLabeler extends Context.Service<
  GatedLabeler,
  {
    readonly label: (input: GatedLabelInput) => Effect.Effect<GatedLabelOutcome, LabelerError>;
  }
>()("GatedLabeler") {}

export const makeGatedLabeler = () =>
  Layer.effect(
    GatedLabeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const inner = yield* Labeler;
      const detector = yield* PersonDetector;
      const stateRef = yield* Ref.make<GatedState>({
        gate: emptyGateState(),
        rateLimit: emptyRateLimitState(),
        last: undefined,
        lastRateLimitWarnAt: undefined,
        lastDetectorWarnAt: undefined,
        lastRealLlmAt: undefined,
        llmCallTimes: [],
      });
      const lock = yield* Semaphore.make(1);
      const gateSettings = {
        motionThreshold: settings.motionThreshold ?? 6,
        maxLabelAgeSeconds: settings.maxLabelAgeSeconds ?? 60,
      };
      const maxCallsPerMinute = settings.llmMaxCallsPerMinute ?? 12;
      const maxAgeMs = gateSettings.maxLabelAgeSeconds * 1_000;
      const filterOn = settings.personFilter === "on";
      const zoneShapes = configuredZones(settings);
      const sampleIntervalMs = (settings.llmSampleSeconds ?? 900) * 1_000;
      const maxCallsPerDay = settings.llmMaxCallsPerDay ?? 500;
      const minPersonConfidence = settings.personMinConfidence ?? 0.5;

      const reuseOrFail = (
        fresh: ReadonlyArray<ZoneLabel> | undefined,
        error: LabelerError,
        reason: GateDecisionReason,
      ): Effect.Effect<GatedLabelOutcome, LabelerError> =>
        fresh === undefined
          ? Effect.fail(error)
          : Effect.succeed({ labels: withReused(fresh, true), gate: { reason } });

      const logDetectorOnce = (state: GatedState, now: number) =>
        Effect.gen(function* () {
          const last = state.lastDetectorWarnAt;
          if (last !== undefined && now - last < WARN_INTERVAL_MS) {
            return state;
          }
          yield* Effect.logWarning({ event: "person_detector_unavailable" });
          return { ...state, lastDetectorWarnAt: now };
        });

      const label = (input: GatedLabelInput): Effect.Effect<GatedLabelOutcome, LabelerError> =>
        lock.withPermit(
          Effect.gen(function* () {
            const crops = input.crops;
            const now = yield* Clock.currentTimeMillis;
            const state = yield* Ref.get(stateRef);
            const fresh =
              state.last !== undefined && now - state.last.at <= maxAgeMs
                ? state.last.labels
                : undefined;

            const decision = decide(state.gate, crops, now, gateSettings);
            if (fresh !== undefined && !decision.call) {
              return { labels: withReused(fresh, true), gate: { reason: decision.reason } };
            }

            let filterResult:
              | { decision: PersonFilterDecision; periodicSample: boolean }
              | undefined;

            if (filterOn) {
              const detection = yield* detector.detect(input.frameJpeg).pipe(
                Effect.map((boxes) => ({ _tag: "Ok" as const, boxes })),
                Effect.catchTag("PersonDetectorError", () =>
                  Effect.succeed({ _tag: "Err" as const }),
                ),
              );
              if (detection._tag === "Err") {
                const next = yield* logDetectorOnce(state, now);
                yield* Ref.set(stateRef, next);
              } else {
                const trimmedTimes = trimLlmCallTimes(state.llmCallTimes, now);
                filterResult = decidePersonFilter({
                  motionReason: decision.reason,
                  boxes: detection.boxes,
                  zones: zoneShapes,
                  minConfidence: minPersonConfidence,
                  lastRealLlmAt: state.lastRealLlmAt,
                  llmCallTimes: trimmedTimes,
                  now,
                  sampleIntervalMs,
                  maxCallsPerDay,
                });

                if (filterResult.decision === "reuse" && fresh !== undefined) {
                  yield* Ref.set(stateRef, {
                    ...state,
                    gate: remember(state.gate, crops, now),
                    llmCallTimes: trimmedTimes,
                  });
                  return {
                    labels: withReused(fresh, true),
                    gate: { reason: decision.reason },
                    filter: filterResult,
                  };
                }

                if (filterResult.decision === "skip_empty") {
                  const at = crops[0]?.at ?? now;
                  yield* Ref.set(stateRef, {
                    ...state,
                    gate: remember(state.gate, crops, now),
                    llmCallTimes: trimmedTimes,
                  });
                  return {
                    labels: skipEmptyLabels(crops, detector.modelName, at),
                    gate: { reason: decision.reason },
                    filter: filterResult,
                  };
                }
              }
            }

            const take = tryTake(state.rateLimit, now, maxCallsPerMinute);
            if (!take.allowed) {
              const lastWarn = state.lastRateLimitWarnAt;
              if (lastWarn === undefined || now - lastWarn >= WARN_INTERVAL_MS) {
                yield* Effect.logWarning({ event: "label_rate_limited" });
                yield* Ref.set(stateRef, { ...state, lastRateLimitWarnAt: now });
              }
              return yield* reuseOrFail(fresh, new LabelerRateLimited({}), decision.reason);
            }

            yield* Ref.set(stateRef, { ...state, rateLimit: take.state });
            return yield* inner.label(crops).pipe(
              Effect.tap((labels) =>
                Ref.update(stateRef, (current) => {
                  const llmCallTimes = trimLlmCallTimes([...current.llmCallTimes, now], now);
                  return {
                    ...current,
                    gate: remember(current.gate, crops, now),
                    last: { labels, at: now },
                    lastRealLlmAt: now,
                    llmCallTimes,
                  };
                }),
              ),
              Effect.map((labels) => ({
                labels: withReused(labels, false, "llm"),
                gate: { reason: decision.reason },
                ...(filterResult === undefined ? {} : { filter: filterResult }),
              })),
              Effect.catch((error) => reuseOrFail(fresh, error, decision.reason)),
            );
          }),
        );

      return { label };
    }),
  );

export const GatedLabelerLive = makeGatedLabeler();
