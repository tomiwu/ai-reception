import { describe, expect, it } from "vitest";
import { splitForAt, splitForBlock, timeBlockId } from "../../../src/core/dataset/split.ts";

describe("dataset split", () => {
  it("puts one time block in one split only", () => {
    const block = timeBlockId(1_205_000, 600_000);
    const splits = new Set(
      [1_100_000, 1_150_000, 1_199_000].map((at) => splitForAt(at, 7, 600_000)),
    );
    expect(splits.size).toBe(1);
    expect(splitForBlock(block, 7)).toBe(splitForAt(1_150_000, 7, 600_000));
  });

  it("is deterministic for the same seed and block", () => {
    const left = splitForAt(9_000_000, 42, 60_000);
    const right = splitForAt(9_000_030, 42, 60_000);
    expect(left).toBe(right);
  });

  it("uses more than one split across blocks", () => {
    const splits = new Set(
      [0, 60_000, 120_000, 180_000, 240_000, 300_000, 360_000, 420_000, 480_000, 540_000].map(
        (at) => splitForAt(at, 42, 60_000),
      ),
    );
    expect(splits.size).toBeGreaterThan(1);
  });
});
