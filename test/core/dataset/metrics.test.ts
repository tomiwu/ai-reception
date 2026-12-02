import { describe, expect, it } from "vitest";
import {
  compareLlmToTruth,
  comparePredictions,
  confusionFromPairs,
} from "../../../src/core/dataset/metrics.ts";
import type { ManifestRow } from "../../../src/core/dataset/types.ts";

const manifestRow = (overrides: Partial<ManifestRow>): ManifestRow => ({
  path: overrides.path ?? "guest/train/person/1000-guest.jpg",
  zone: "guest",
  split: "train",
  class: "person",
  persons: 1,
  labelSource: "human_explicit",
  llmPersons: 1,
  llmConfidence: 0.8,
  model: "test-model",
  at: 1_000,
  frameId: "1000",
  alertOutcome: "",
  ...overrides,
});

describe("dataset metrics", () => {
  it("matches hand-computed confusion for person class", () => {
    const metrics = confusionFromPairs([
      { truth: "person", pred: "person" },
      { truth: "empty", pred: "person" },
      { truth: "person", pred: "empty" },
      { truth: "empty", pred: "empty" },
    ]);
    expect(metrics.confusion).toEqual({ tp: 1, fp: 1, tn: 1, fn: 1 });
    expect(metrics.accuracy).toBe(0.5);
    expect(metrics.precision).toBe(0.5);
    expect(metrics.recall).toBe(0.5);
    expect(metrics.f1).toBe(0.5);
  });

  it("uses only human_explicit as ground truth by default", () => {
    const manifest = [
      manifestRow({ path: "a", labelSource: "human_explicit", persons: 1 }),
      manifestRow({ path: "b", labelSource: "human_implicit", persons: 0, class: "empty" }),
      manifestRow({ path: "c", labelSource: "llm", persons: 1 }),
    ];
    const predictions = [
      { path: "a", class: "person" as const, confidence: 0.9 },
      { path: "b", class: "empty" as const, confidence: 0.9 },
      { path: "c", class: "person" as const, confidence: 0.9 },
    ];
    const pairs = comparePredictions(manifest, predictions, "explicit");
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.truth).toBe("person");
  });

  it("reports llm accuracy against human_explicit labels", () => {
    const manifest = [
      manifestRow({ labelSource: "human_explicit", persons: 0, class: "empty", llmPersons: 1 }),
      manifestRow({
        path: "guest/train/empty/2000-guest.jpg",
        frameId: "2000",
        labelSource: "human_explicit",
        persons: 0,
        class: "empty",
        llmPersons: 0,
      }),
    ];
    const llmPairs = compareLlmToTruth(manifest, "explicit");
    const metrics = confusionFromPairs(llmPairs);
    expect(metrics.confusion.tp).toBe(0);
    expect(metrics.confusion.fp).toBe(1);
    expect(metrics.confusion.tn).toBe(1);
    expect(metrics.accuracy).toBe(0.5);
  });
});
