import { describe, expect, it } from "vitest";
import { emptyRateLimitState, tryTake } from "../../src/core/rateLimit.ts";

describe("rate limit sliding window", () => {
  it("allows calls under the limit", () => {
    let state = emptyRateLimitState();
    for (let index = 0; index < 12; index++) {
      const result = tryTake(state, index * 1_000, 12);
      expect(result.allowed).toBe(true);
      state = result.state;
    }
  });

  it("blocks the thirteenth call inside one minute", () => {
    let state = emptyRateLimitState();
    for (let index = 0; index < 12; index++) {
      const result = tryTake(state, index * 1_000, 12);
      state = result.state;
    }
    const blocked = tryTake(state, 11_000, 12);
    expect(blocked.allowed).toBe(false);
    expect(blocked.state.calls).toHaveLength(12);
  });

  it("drops calls older than one minute", () => {
    let state = emptyRateLimitState();
    const first = tryTake(state, 0, 2);
    state = first.state;
    const second = tryTake(state, 30_000, 2);
    state = second.state;
    const thirdAtOneMinute = tryTake(state, 60_001, 2);
    expect(thirdAtOneMinute.allowed).toBe(true);
    expect(thirdAtOneMinute.state.calls).toEqual([30_000, 60_001]);
  });
});
