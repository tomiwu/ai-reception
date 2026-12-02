import { Clock, Context, Effect, Layer, Ref, Semaphore } from "effect";
import { SettingsConfig, usesLocalForState } from "../config/Config.ts";
import { decideLocalSwitch } from "../core/localSwitch.ts";
import {
  decide,
  emptyGateState,
  type GateDecisionReason,
  type GateState,
  remember,
} from "../core/motionGate.ts";
import {
  decidePersonFilter,
  type PersonBox,
  type PersonFilterResult,
  personsInZone,
  trimLlmCallTimes,
} from "../core/personFilter.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../core/rateLimit.ts";
import { configuredZones } from "../core/zones.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import { LocalClassifier } from "./LocalClassifier.ts";
import { Labeler, type LabelerError, LabelerRateLimited, type ZoneLabel } from "./Labeler.ts";
import { PersonDetector } from "./PersonDetector.ts";

export type GatedZoneLabel = ZoneLabel & {
  readonly reused: boolean;
  // "person_filter": the ONNX person detector made the label, not the LLM or the zone classifier.
  readonly source?: "llm" | "person_filter" | "local";
};

export type LocalLabelChosen = "local" | "llm" | "llm_fallback";

export type GatedLabelOutcome = {
  readonly labels: ReadonlyArray<GatedZoneLabel>;
  readonly gate: { readonly reason: GateDecisionReason };
  readonly filter?: PersonFilterResult | undefined;
  // Local classifier labels from this frame. Set in local mode.
  readonly local?: ReadonlyArray<ZoneLabel>;
  readonly chosen?: LocalLabelChosen;
};

export type GatedLabelerHealth = {
  readonly status: "ok" | "failing";
  readonly llmCallsLastHour: number;
};

const HOUR_MS = 3_600_000;

const llmCallsLastHour = (llmCallTimes: ReadonlyArray<number>, now: number): number =>
  trimLlmCallTimes(llmCallTimes, now).filter((at) => now - at < HOUR_MS).length;

export type GatedLabelInput = {
  readonly frameJpeg: Uint8Array;
  readonly crops: ReadonlyArray<ZoneCrop>;
};

type GatedState = {
  readonly gate: GateState;
  readonly rateLimit: RateLimitState;
  readonly last:
    | { readonly labels: ReadonlyArray<GatedZoneLabel>; readonly at: number }
    | undefined;
  readonly lastRateLimitWarnAt: number | undefined;
  readonly lastDetectorWarnAt: number | undefined;
  // Start times of LLM calls in the last 24 hours, oldest first.
  readonly llmCallTimes: ReadonlyArray<number>;
  readonly labelerStatus: "ok" | "failing";
};

const WARN_INTERVAL_MS = 60_000;

const asReused = (labels: ReadonlyArray<GatedZoneLabel>): ReadonlyArray<GatedZoneLabel> =>
  labels.map((label) => ({ ...label, reused: true }));

export class GatedLabeler extends Context.Service<
  GatedLabeler,
  {
    readonly label: (input: GatedLabelInput) => Effect.Effect<GatedLabelOutcome, LabelerError>;
    readonly health: Effect.Effect<GatedLabelerHealth>;
  }
>()("GatedLabeler") {}

export const makeGatedLabeler = () =>
  Layer.effect(
    GatedLabeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const inner = yield* Labeler;
      const detector = yield* PersonDetector;
      const localClassifier = yield* LocalClassifier;
      const stateRef = yield* Ref.make<GatedState>({
        gate: emptyGateState(),
        rateLimit: emptyRateLimitState(),
        last: undefined,
        lastRateLimitWarnAt: undefined,
        lastDetectorWarnAt: undefined,
        llmCallTimes: [],
        labelerStatus: "ok",
      });
      // One call at a time, so the gate and the rate limit see each call.
      const lock = yield* Semaphore.make(1);
      const gateSettings = {
        motionThreshold: settings.motionThreshold ?? 6,
        maxLabelAgeSeconds: settings.maxLabelAgeSeconds ?? 60,
      };
      const maxCallsPerMinute = settings.llmMaxCallsPerMinute ?? 12;
      const maxAgeMs = gateSettings.maxLabelAgeSeconds * 1_000;
      const filterOn = settings.personFilter === "on";
      const zones = configuredZones(settings);
      const sampleIntervalMs = (settings.llmSampleSeconds ?? 900) * 1_000;
      const maxCallsPerDay = settings.llmMaxCallsPerDay ?? 500;
      const minConfidence = settings.personMinConfidence ?? 0.5;
      const localOn = usesLocalForState(settings.localMode);
      const localMinConfidence = settings.localMinConfidence ?? 0.8;

      const setLabelerStatus = (status: GatedState["labelerStatus"]) =>
        Ref.update(stateRef, (state) => ({ ...state, labelerStatus: status }));

      const reuseOrFail = (
        fresh: ReadonlyArray<GatedZoneLabel> | undefined,
        error: LabelerError,
        gate: GatedLabelOutcome["gate"],
      ): Effect.Effect<GatedLabelOutcome, LabelerError> =>
        fresh === undefined
          ? Effect.fail(error)
          : Effect.succeed({ labels: asReused(fresh), gate });

      const warnOncePerMinute = (
        key: "lastRateLimitWarnAt" | "lastDetectorWarnAt",
        now: number,
        message: Record<string, string>,
      ) =>
        Ref.modify(stateRef, (state): readonly [boolean, GatedState] => {
          const last = state[key];
          const due = last === undefined || now - last >= WARN_INTERVAL_MS;
          return [due, due ? { ...state, [key]: now } : state];
        }).pipe(Effect.flatMap((due) => (due ? Effect.logWarning(message) : Effect.void)));

      // Gives undefined when the filter is off or the detector fails: then the LLM path is as before.
      const runFilter = (
        frameJpeg: Uint8Array,
        motionReason: GateDecisionReason,
        llmCallTimes: ReadonlyArray<number>,
        now: number,
      ) =>
        filterOn
          ? detector.detect(frameJpeg).pipe(
              Effect.map((boxes) => ({
                boxes,
                result: decidePersonFilter({
                  motionReason,
                  boxes,
                  zones,
                  minConfidence,
                  lastRealLlmAt: llmCallTimes.at(-1),
                  llmCallTimes,
                  now,
                  sampleIntervalMs,
                  maxCallsPerDay,
                }),
              })),
              Effect.catchTag("PersonDetectorError", (error) =>
                warnOncePerMinute("lastDetectorWarnAt", now, {
                  event: "person_detector_unavailable",
                  reason: error.reason,
                }).pipe(Effect.as(undefined)),
              ),
            )
          : Effect.succeed(undefined);

      const detectorLabels = (
        boxes: ReadonlyArray<PersonBox>,
        at: number,
      ): ReadonlyArray<GatedZoneLabel> =>
        zones.map(({ zone, shape }) => ({
          zone,
          persons: personsInZone(boxes, shape, minConfidence),
          confidence: 1,
          model: detector.modelName,
          at,
          reused: false,
          source: "person_filter",
        }));

      const label = (input: GatedLabelInput): Effect.Effect<GatedLabelOutcome, LabelerError> =>
        lock.withPermit(
          Effect.gen(function* () {
            const { crops } = input;
            const now = yield* Clock.currentTimeMillis;
            const state = yield* Ref.get(stateRef);
            const fresh =
              state.last !== undefined && now - state.last.at <= maxAgeMs
                ? state.last.labels
                : undefined;

            const decision = decide(state.gate, crops, now, gateSettings);
            const gate = { reason: decision.reason };
            if (fresh !== undefined && !decision.call) {
              return { labels: asReused(fresh), gate };
            }

            const llmCallTimes = trimLlmCallTimes(state.llmCallTimes, now);
            const filtered = yield* runFilter(input.frameJpeg, decision.reason, llmCallTimes, now);
            const filter = filtered?.result;
            // The detector labels count as the last labels, so a still empty scene reuses them.
            if (filtered?.result.decision === "skip_empty") {
              const labels = detectorLabels(filtered.boxes, crops[0]?.at ?? now);
              yield* Ref.update(stateRef, (current) => ({
                ...current,
                gate: remember(current.gate, crops, now),
                last: { labels, at: now },
                labelerStatus: "ok" as const,
              }));
              return { labels, gate, filter };
            }

            const take = tryTake(state.rateLimit, now, maxCallsPerMinute);
            if (!take.allowed) {
              yield* warnOncePerMinute("lastRateLimitWarnAt", now, { event: "label_rate_limited" });
              if (fresh === undefined) {
                yield* setLabelerStatus("failing");
              }
              return yield* reuseOrFail(fresh, new LabelerRateLimited({}), gate);
            }

            let pendingLocal:
              | {
                  readonly local: ReadonlyArray<ZoneLabel> | undefined;
                  readonly chosen: LocalLabelChosen;
                }
              | undefined;

            if (localOn) {
              const local = yield* localClassifier.label(crops).pipe(
                Effect.match({
                  onFailure: () => undefined,
                  onSuccess: (labels) => labels,
                }),
              );
              const decision = decideLocalSwitch({
                zones: zones.map(({ zone }) => zone),
                local,
                localMinConfidence,
                personFilter: filter,
              });
              if (decision === "use_local" && local !== undefined) {
                const labels = local.map(
                  (label): GatedZoneLabel => ({
                    ...label,
                    reused: false,
                    source: "local",
                  }),
                );
                yield* Ref.update(stateRef, (current) => ({
                  ...current,
                  rateLimit: take.state,
                  gate: remember(current.gate, crops, now),
                  last: { labels, at: now },
                  labelerStatus: "ok" as const,
                }));
                return {
                  labels,
                  gate,
                  filter,
                  local,
                  chosen: "local" as const,
                };
              }
              pendingLocal = {
                local,
                chosen: local === undefined ? "llm_fallback" : "llm",
              };
            }

            // A failed call also uses the daily budget. Thus keep the time before the call.
            yield* Ref.update(stateRef, (current) => ({
              ...current,
              rateLimit: take.state,
              llmCallTimes: [...llmCallTimes, now],
            }));
            return yield* inner.label(crops).pipe(
              Effect.map((labels) =>
                labels.map((label) => ({ ...label, reused: false, source: "llm" as const })),
              ),
              Effect.tap((labels) =>
                Ref.update(stateRef, (current) => ({
                  ...current,
                  gate: remember(current.gate, crops, now),
                  last: { labels, at: now },
                  labelerStatus: "ok" as const,
                })),
              ),
              Effect.map((labels): GatedLabelOutcome => {
                const outcome: GatedLabelOutcome = { labels, gate, filter };
                if (pendingLocal === undefined) {
                  return outcome;
                }
                return {
                  ...outcome,
                  ...(pendingLocal.local === undefined ? {} : { local: pendingLocal.local }),
                  chosen: pendingLocal.chosen,
                };
              }),
              Effect.catch((error) =>
                setLabelerStatus("failing").pipe(Effect.andThen(reuseOrFail(fresh, error, gate))),
              ),
            );
          }),
        );

      const health = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const state = yield* Ref.get(stateRef);
        return {
          status: state.labelerStatus,
          llmCallsLastHour: llmCallsLastHour(state.llmCallTimes, now),
        };
      });

      return { label, health };
    }),
  );

export const GatedLabelerLive = makeGatedLabeler();
