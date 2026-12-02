import { describe, expect, it } from "vitest";
import { thresholdAgreement } from "../../../src/core/dataset/metrics.ts";

describe("thresholdAgreement", () => {
  it("counts accuracy above confidence cutoffs", () => {
    const rows = [
      { truth: "person" as const, pred: "person" as const, confidence: 0.95 },
      { truth: "empty" as const, pred: "person" as const, confidence: 0.55 },
      { truth: "empty" as const, pred: "empty" as const, confidence: 0.4 },
    ];
    const report = thresholdAgreement(rows, [0.5, 0.9]);
    expect(report[0]).toEqual({ threshold: 0.5, count: 2, accuracy: 0.5 });
    expect(report[1]).toEqual({ threshold: 0.9, count: 1, accuracy: 1 });
  });
});
