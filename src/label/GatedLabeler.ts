import { Clock, Context, Effect, Layer, Option, Ref, Semaphore } from "effect";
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
  trimLlmCallTimes,
  zonePersons,
} from "../core/personFilter.ts";
import { PERSON_FILTER_EMPTY_CONFIDENCE } from "../core/staffOccupancy.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../core/rateLimit.ts";
import { configuredZones } from "../core/zones.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import { FaceBlur } from "./FaceBlur.ts";
import {
  LabelerBadResponse,
  type LabelerError,
  LabelerRateLimited,
  type ZoneLabel,
} from "./Labeler.ts";
import { LocalClassifier } from "./LocalClassifier.ts";
import { LlmUsage } from "./LlmUsage.ts";
import { PersonDetector } from "./PersonDetector.ts";
import { ShadowEvaluation } from "./ShadowEvaluation.ts";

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
  readonly staffBoxPresent?: boolean;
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
  readonly lastLocalWarnAt: number | undefined;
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
      const faceBlur = yield* FaceBlur;
      const detector = yield* PersonDetector;
      const localClassifier = yield* LocalClassifier;
      const shadowEvaluation = yield* ShadowEvaluation;
      const llmUsage = yield* LlmUsage;
      const stateRef = yield* Ref.make<GatedState>({
        gate: emptyGateState(),
        rateLimit: emptyRateLimitState(),
        last: undefined,
        lastRateLimitWarnAt: undefined,
        lastDetectorWarnAt: undefined,
        lastLocalWarnAt: undefined,
        llmCallTimes: [],
        labelerStatus: "ok",
      });
      // One call at a time, so the gate and the rate limit see each call.
      const lock = yield* Semaphore.make(1);
      const motionGateEnabled = settings.motionGate === "on";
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
      const staffMinConfidence = settings.staffMinConfidence ?? 0.2;
      const staffZone = zones.find(({ zone }) => zone === "staff");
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
        key: "lastRateLimitWarnAt" | "lastDetectorWarnAt" | "lastLocalWarnAt",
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
          ? Effect.gen(function* () {
              const detectStarted = yield* Clock.currentTimeMillis;
              const detected = yield* detector.detect(frameJpeg).pipe(
                Effect.map((boxes) => boxes),
                Effect.catchTag("PersonDetectorError", (error) =>
                  warnOncePerMinute("lastDetectorWarnAt", now, {
                    event: "person_detector_unavailable",
                    reason: error.reason,
                  }).pipe(Effect.as(undefined)),
                ),
              );
              if (detected === undefined) {
                return undefined;
              }
              const detectMs = (yield* Clock.currentTimeMillis) - detectStarted;
              return {
                boxes: detected,
                detectMs,
                result: decidePersonFilter({
                  motionReason,
                  motionGateEnabled,
                  boxes: detected,
                  zones,
                  minConfidence,
                  staffMinConfidence,
                  lastRealLlmAt: llmCallTimes.at(-1),
                  llmCallTimes,
                  now,
                  sampleIntervalMs,
                  maxCallsPerDay,
                }),
              };
            })
          : Effect.succeed(undefined);

      const detectorLabels = (
        boxes: ReadonlyArray<PersonBox>,
        at: number,
      ): ReadonlyArray<GatedZoneLabel> =>
        zones.map((named) => {
          const persons = zonePersons(named, boxes, minConfidence, staffMinConfidence);
          return {
            zone: named.zone,
            persons,
            // A detector miss in the staff zone is not an authoritative empty observation.
            confidence: named.zone === "staff" && persons < 1 ? PERSON_FILTER_EMPTY_CONFIDENCE : 1,
            model: detector.modelName,
            at,
            reused: false,
            source: "person_filter",
          };
        });

      const reusedOutcome = (
        labels: ReadonlyArray<GatedZoneLabel>,
        gate: GatedLabelOutcome["gate"],
      ): GatedLabelOutcome => {
        const reused = asReused(labels);
        if (!localOn) {
          return { labels: reused, gate };
        }
        if (reused.some((label) => label.source === "local")) {
          return { labels: reused, gate, local: reused, chosen: "local" };
        }
        if (reused.some((label) => label.source === "llm")) {
          return { labels: reused, gate, chosen: "llm" };
        }
        return { labels: reused, gate };
      };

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

            const motion = decide(state.gate, crops, now, gateSettings);
            const llmCallTimes = trimLlmCallTimes(state.llmCallTimes, now);
            // The detector runs on each frame, also on a still scene.
            const filtered = yield* runFilter(input.frameJpeg, motion.reason, llmCallTimes, now);
            const filter = filtered?.result;
            // Without detector boxes (filter off or detector error), the motion gate is the cost guard.
            const motionGateOn = motionGateEnabled || filtered === undefined;
            const gate = { reason: motionGateOn ? motion.reason : ("changed" as const) };

            const storeLabels = (labels: ReadonlyArray<GatedZoneLabel>, updateGate: boolean) =>
              Ref.update(stateRef, (current) => ({
                ...current,
                gate: updateGate ? remember(current.gate, crops, now) : current.gate,
                last: { labels, at: now },
                labelerStatus: "ok" as const,
              }));

            const staffBoxPresent =
              filtered !== undefined &&
              staffZone !== undefined &&
              zonePersons(staffZone, filtered.boxes, minConfidence, staffMinConfidence) > 0;
            const attachStaffBox = (outcome: GatedLabelOutcome): GatedLabelOutcome =>
              filtered === undefined ? outcome : { ...outcome, staffBoxPresent };

            const detectorOutcome = (boxes: ReadonlyArray<PersonBox>) => {
              const labels = detectorLabels(boxes, crops[0]?.at ?? now);
              return storeLabels(labels, false).pipe(
                Effect.as({ labels, gate, filter, staffBoxPresent }),
              );
            };

            const filterCallsLlm = filter?.decision === "call_llm";

            // A still scene: fresh detector labels, or the last labels again without the detector.
            if (fresh !== undefined && motionGateOn && !motion.call && !filterCallsLlm) {
              return filtered === undefined
                ? reusedOutcome(fresh, gate)
                : yield* detectorOutcome(filtered.boxes);
            }

            let pendingLocal:
              | {
                  readonly local: ReadonlyArray<ZoneLabel> | undefined;
                  readonly chosen: LocalLabelChosen;
                }
              | undefined;

            if (localOn) {
              const classified = yield* localClassifier.label(crops).pipe(
                Effect.match({
                  onFailure: (error) => ({ _tag: "Fail" as const, error }),
                  onSuccess: (labels) => ({ _tag: "Ok" as const, labels }),
                }),
              );
              if (classified._tag === "Fail") {
                if (classified.error.logged !== true) {
                  yield* warnOncePerMinute("lastLocalWarnAt", now, {
                    event: "local_classifier_failed",
                    reason: classified.error.reason,
                  });
                }
                if (filtered !== undefined && filtered.result.decision === "skip_empty") {
                  return yield* detectorOutcome(filtered.boxes);
                }
                pendingLocal = { local: undefined, chosen: "llm_fallback" };
              } else {
                const local = classified.labels;
                const switchDecision = decideLocalSwitch({
                  zones: zones.map(({ zone }) => zone),
                  local,
                  localMinConfidence,
                  personFilter: filter,
                });
                if (switchDecision === "use_local") {
                  const labels = local.map(
                    (item): GatedZoneLabel => ({
                      ...item,
                      reused: false,
                      source: "local",
                    }),
                  );
                  yield* storeLabels(labels, true);
                  return attachStaffBox({ labels, gate, filter, local, chosen: "local" });
                }
                pendingLocal = { local, chosen: "llm" };
              }
            } else if (filtered !== undefined && filtered.result.decision === "skip_empty") {
              return yield* detectorOutcome(filtered.boxes);
            }

            const take = tryTake(state.rateLimit, now, maxCallsPerMinute);
            if (!take.allowed) {
              yield* warnOncePerMinute("lastRateLimitWarnAt", now, { event: "label_rate_limited" });
              if (fresh === undefined) {
                yield* setLabelerStatus("failing");
              }
              return yield* reuseOrFail(fresh, new LabelerRateLimited({}), gate);
            }

            // Blur before the budget is used. A frame that is not sent does not use the budget.
            const llmCrops = yield* faceBlur
              .llmCrops({ frameJpeg: input.frameJpeg, crops, personBoxes: filtered?.boxes })
              .pipe(
                Effect.tapError((error) =>
                  Effect.logWarning({ event: "face_blur_failed", reason: error.reason }),
                ),
                Effect.option,
              );
            if (Option.isNone(llmCrops)) {
              if (fresh === undefined) {
                yield* setLabelerStatus("failing");
              }
              return yield* reuseOrFail(
                fresh,
                new LabelerBadResponse({ reason: "face_blur_failed" }),
                gate,
              );
            }

            const nextCallTimes = [...llmCallTimes, now];
            const geminiCalls24h = trimLlmCallTimes(nextCallTimes, now).length;
            yield* Effect.logInfo({
              event: "gemini_frame_label",
              geminiCalls24h,
              periodicSample: filter?.periodicSample ?? false,
              alertCandidate: filter?.decision === "call_llm" && !filter.periodicSample,
            });
            // A failed call also uses the daily budget. Thus keep the time before the call.
            yield* Ref.update(stateRef, (current) => ({
              ...current,
              rateLimit: take.state,
              llmCallTimes: nextCallTimes,
            }));
            const usageBefore = yield* llmUsage.snapshot();
            const flashLiteStartedAt = yield* Clock.currentTimeMillis;
            const frameId = String(crops[0]?.at ?? now);
            return yield* shadowEvaluation
              .runFlashLiteAndLog({
                frameId,
                at: crops[0]?.at ?? now,
                frameJpeg: input.frameJpeg,
                filter,
                boxes: filtered?.boxes,
                yoloxLatencyMs: filtered?.detectMs ?? 0,
                flashLiteStartedAt,
                usageBefore,
                crops: llmCrops.value,
              })
              .pipe(
                Effect.map((labels) =>
                  labels.map((item) => ({ ...item, reused: false, source: "llm" as const })),
                ),
                Effect.tap((labels) => storeLabels(labels, true)),
                Effect.map(
                  (labels): GatedLabelOutcome =>
                    attachStaffBox(
                      pendingLocal === undefined
                        ? { labels, gate, filter }
                        : {
                            labels,
                            gate,
                            filter,
                            ...(pendingLocal.local === undefined
                              ? {}
                              : { local: pendingLocal.local }),
                            chosen: pendingLocal.chosen,
                          },
                    ),
                ),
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
