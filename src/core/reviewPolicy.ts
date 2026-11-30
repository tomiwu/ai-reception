import { utcDayKey } from "./utcDay.ts";
import type { Zone } from "./zones.ts";

const HOUR_MS = 3_600_000;

// A frame with no other reason to send is a sample candidate with a chance of one in this number.
const SAMPLE_ONE_IN = 100;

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
  readonly labels: ReadonlyArray<ReviewLabel>;
  // Labels from the local model (#17). The LLM and the local model can disagree.
  readonly localLabels?: ReadonlyArray<LocalZoneLabel>;
  // The zone whose occupancy changed on this frame.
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

// The reasons in order of priority. Only frames with a real LLM call can go to review.
const sendReason = (
  candidate: ReviewCandidate,
  config: ReviewPolicyConfig,
): ReviewSendReason | undefined => {
  const llmLabels = candidate.labels.filter((label) => !label.reused);
  if (llmLabels.length === 0) {
    return undefined;
  }
  if (llmLabels.some((label) => label.confidence < config.lowConfidence)) {
    return "low_confidence";
  }
  const disagree = candidate.labels.some((llm) =>
    candidate.localLabels?.some(
      (local) => local.zone === llm.zone && local.persons !== llm.persons,
    ),
  );
  if (disagree) {
    return "disagreement";
  }
  return candidate.zoneChange === undefined ? "sample" : "zone_change";
};

export const emptyReviewPolicyState = (at: number): ReviewPolicyState => ({
  sentFrameIds: [],
  sendTimes: [],
  sampleSent: 0,
  dayKey: utcDayKey(at),
});

// A new UTC day resets the sample count. The sent frame ids stay.
const rollDay = (state: ReviewPolicyState, at: number): ReviewPolicyState =>
  state.dayKey === utcDayKey(at)
    ? state
    : { ...emptyReviewPolicyState(at), sentFrameIds: state.sentFrameIds };

export const decideReview = (
  state: ReviewPolicyState,
  config: ReviewPolicyConfig,
  candidate: ReviewCandidate,
  now: number,
  random: RandomSource,
): { readonly state: ReviewPolicyState; readonly decision: ReviewDecision } => {
  const today = rollDay(state, now);
  const skip = { state: today, decision: { _tag: "Skip" } } as const;
  const reason = today.sentFrameIds.includes(candidate.frameId)
    ? undefined
    : sendReason(candidate, config);
  const recent = today.sendTimes.filter((at) => now - at < HOUR_MS);
  if (reason === undefined || recent.length >= config.maxPerHour) {
    return skip;
  }
  if (
    reason === "sample" &&
    (today.sampleSent >= config.samplePerDay || random.nextInt(SAMPLE_ONE_IN) !== 0)
  ) {
    return skip;
  }
  return {
    state: {
      ...today,
      sentFrameIds: [...today.sentFrameIds, candidate.frameId],
      sendTimes: [...recent, now],
      sampleSent: reason === "sample" ? today.sampleSent + 1 : today.sampleSent,
    },
    decision: { _tag: "Send", reason },
  };
};
