import type { Zone } from "./zones.ts";
import { utcDayKey } from "./utcDay.ts";

const HOUR_MS = 3_600_000;

export type ReviewLabel = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number;
  readonly reused: boolean;
};

export type LocalZoneLabel = {
  readonly zone: Zone;
  readonly persons: number;
};

export type ReviewCandidate = {
  readonly frameId: string;
  readonly at: number;
  readonly labels: ReadonlyArray<ReviewLabel>;
  readonly localLabels?: ReadonlyArray<LocalZoneLabel>;
  readonly zoneChange?: Zone;
};

export type ReviewPolicyConfig = {
  readonly lowConfidence: number;
  readonly maxPerHour: number;
  readonly samplePerDay: number;
};

export type ReviewPolicyState = {
  readonly sentFrameIds: ReadonlyArray<string>;
  readonly sendTimes: ReadonlyArray<number>;
  readonly sampleSent: number;
  readonly dayKey: string;
};

export type ReviewSendReason = "low_confidence" | "disagreement" | "zone_change" | "sample";

export type ReviewDecision =
  | { readonly _tag: "Skip" }
  | { readonly _tag: "Send"; readonly reason: ReviewSendReason };

export type RandomSource = {
  readonly nextInt: (max: number) => number;
};

const pruneHour = (times: ReadonlyArray<number>, now: number): ReadonlyArray<number> =>
  times.filter((at) => now - at < HOUR_MS);

const hasLlmCall = (labels: ReadonlyArray<ReviewLabel>): boolean =>
  labels.some((label) => !label.reused);

const tier = (
  candidate: ReviewCandidate,
  config: ReviewPolicyConfig,
): ReviewSendReason | undefined => {
  if (!hasLlmCall(candidate.labels)) {
    return undefined;
  }
  if (candidate.labels.some((label) => !label.reused && label.confidence < config.lowConfidence)) {
    return "low_confidence";
  }
  if (candidate.localLabels !== undefined) {
    for (const llm of candidate.labels) {
      const local = candidate.localLabels.find((item) => item.zone === llm.zone);
      if (local !== undefined && local.persons !== llm.persons) {
        return "disagreement";
      }
    }
  }
  if (candidate.zoneChange !== undefined) {
    return "zone_change";
  }
  return "sample";
};

export const emptyReviewPolicyState = (at: number): ReviewPolicyState => ({
  sentFrameIds: [],
  sendTimes: [],
  sampleSent: 0,
  dayKey: utcDayKey(at),
});

const rollDay = (state: ReviewPolicyState, at: number): ReviewPolicyState => {
  const dayKey = utcDayKey(at);
  if (state.dayKey === dayKey) {
    return state;
  }
  return { ...emptyReviewPolicyState(at), sentFrameIds: state.sentFrameIds };
};

export const decideReview = (
  state: ReviewPolicyState,
  config: ReviewPolicyConfig,
  candidate: ReviewCandidate,
  now: number,
  random: RandomSource,
): { readonly state: ReviewPolicyState; readonly decision: ReviewDecision } => {
  let next = rollDay(state, now);
  if (next.sentFrameIds.includes(candidate.frameId)) {
    return { state: next, decision: { _tag: "Skip" } };
  }
  const reason = tier(candidate, config);
  if (reason === undefined) {
    return { state: next, decision: { _tag: "Skip" } };
  }
  const recent = pruneHour(next.sendTimes, now);
  if (recent.length >= config.maxPerHour) {
    return { state: next, decision: { _tag: "Skip" } };
  }
  if (reason === "sample") {
    if (next.sampleSent >= config.samplePerDay) {
      return { state: next, decision: { _tag: "Skip" } };
    }
    if (random.nextInt(100) !== 0) {
      return { state: next, decision: { _tag: "Skip" } };
    }
  }
  next = {
    ...next,
    sentFrameIds: [...next.sentFrameIds, candidate.frameId],
    sendTimes: [...recent, now],
    sampleSent: reason === "sample" ? next.sampleSent + 1 : next.sampleSent,
  };
  return { state: next, decision: { _tag: "Send", reason } };
};
