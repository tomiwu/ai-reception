import { describe, expect, it } from "vitest";
import { buildGroupedEval } from "../../../src/core/dataset/evalReport.ts";
import type { ManifestRow } from "../../../src/core/dataset/types.ts";

const row = (overrides: Partial<ManifestRow>): ManifestRow => ({
  path: overrides.path ?? "guest/train/person/1000-guest.jpg",
  zone: "guest",
  split: "train",
  class: "person",
  persons: 1,
  labelSource: "human_explicit",
  llmPersons: 0,
  llmConfidence: 0.9,
  model: "m1",
  at: 1000,
  frameId: "1000",
  alertOutcome: "",
  ...overrides,
});

describe("eval report", () => {
  it("builds grouped metrics for model and llm", () => {
    const manifest = [
      row({ path: "a", persons: 1, llmPersons: 0 }),
      row({
        path: "b",
        persons: 0,
        class: "empty",
        llmPersons: 0,
        frameId: "2000",
      }),
    ];
    const predictions = [
      { path: "a", class: "person" as const, confidence: 0.95 },
      { path: "b", class: "empty" as const, confidence: 0.6 },
    ];
    const groups = buildGroupedEval(manifest, predictions, "explicit");
    expect(groups).toHaveLength(1);
    expect(groups[0]?.modelVsHuman.accuracy).toBe(1);
    expect(groups[0]?.llmVsHuman.accuracy).toBe(0.5);
    expect(groups[0]?.thresholdAgreement.length).toBeGreaterThan(0);
  });
});
