import { describe, expect, it } from "vitest";
import {
  decideReview,
  emptyReviewPolicyState,
  type ReviewCandidate,
  type ReviewPolicyConfig,
} from "../../src/core/reviewPolicy.ts";

const config: ReviewPolicyConfig = {
  lowConfidence: 0.7,
  maxPerHour: 6,
  samplePerDay: 4,
};

const alwaysSample: { nextInt: (max: number) => number } = {
  nextInt: (max) => (max > 0 ? 0 : 0),
};

const neverSample: { nextInt: (max: number) => number } = {
  nextInt: () => 99,
};

const frame = (frameId: string, overrides: Partial<ReviewCandidate> = {}): ReviewCandidate => ({
  frameId,
  at: Number(frameId),
  labels: [
    { zone: "guest", persons: 1, confidence: 0.9, reused: false },
    { zone: "staff", persons: 0, confidence: 0.91, reused: false },
  ],
  ...overrides,
});

describe("reviewPolicy", () => {
  it("sends low confidence labels before other reasons", () => {
    const state = emptyReviewPolicyState(1_000);
    const low = frame("1000", {
      labels: [{ zone: "guest", persons: 1, confidence: 0.4, reused: false }],
    });
    const change = frame("1001", { zoneChange: "guest" });
    const first = decideReview(state, config, low, 1_000, neverSample);
    expect(first.decision).toEqual({ _tag: "Send", reason: "low_confidence" });
    const second = decideReview(first.state, config, change, 2_000, neverSample);
    expect(second.decision).toEqual({ _tag: "Send", reason: "zone_change" });
  });

  it("skips frames where every label was reused", () => {
    const state = emptyReviewPolicyState(1_000);
    const result = decideReview(
      state,
      config,
      frame("1000", {
        labels: [{ zone: "guest", persons: 1, confidence: 0.2, reused: true }],
      }),
      1_000,
      alwaysSample,
    );
    expect(result.decision).toEqual({ _tag: "Skip" });
  });

  it("never sends the same frame twice", () => {
    const state = emptyReviewPolicyState(1_000);
    const low = frame("1000", {
      labels: [{ zone: "guest", persons: 1, confidence: 0.2, reused: false }],
    });
    const first = decideReview(state, config, low, 1_000, neverSample);
    const again = decideReview(first.state, config, low, 1_500, neverSample);
    expect(again.decision).toEqual({ _tag: "Skip" });
  });

  it("rate limits review messages per hour", () => {
    let state = emptyReviewPolicyState(0);
    for (let index = 0; index < 6; index++) {
      const result = decideReview(
        state,
        config,
        frame(String(index * 1_000), {
          labels: [{ zone: "guest", persons: 1, confidence: 0.2, reused: false }],
        }),
        index * 1_000,
        neverSample,
      );
      expect(result.decision._tag).toBe("Send");
      state = result.state;
    }
    const blocked = decideReview(
      state,
      config,
      frame("7000", {
        labels: [{ zone: "guest", persons: 1, confidence: 0.2, reused: false }],
      }),
      6_000,
      neverSample,
    );
    expect(blocked.decision).toEqual({ _tag: "Skip" });
  });

  it("samples other frames with a deterministic random source", () => {
    const state = emptyReviewPolicyState(1_000);
    const skipped = decideReview(state, config, frame("1000"), 1_000, neverSample);
    expect(skipped.decision).toEqual({ _tag: "Skip" });
    const sampled = decideReview(skipped.state, config, frame("2000"), 2_000, alwaysSample);
    expect(sampled.decision).toEqual({ _tag: "Send", reason: "sample" });
    const skippedAgain = decideReview(sampled.state, config, frame("3000"), 3_000, neverSample);
    expect(skippedAgain.decision).toEqual({ _tag: "Skip" });
  });

  it("prefers disagreement over zone change and sample", () => {
    const state = emptyReviewPolicyState(1_000);
    const result = decideReview(
      state,
      config,
      frame("1000", {
        zoneChange: "staff",
        localLabels: [{ zone: "guest", persons: 0 }],
      }),
      1_000,
      alwaysSample,
    );
    expect(result.decision).toEqual({ _tag: "Send", reason: "disagreement" });
  });
});
