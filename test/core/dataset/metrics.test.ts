import { describe, expect, it } from "vitest";
import {
  compareLlmToTruth,
  compareModelToLlm,
  compareModelToTruth,
  personMetrics,
} from "../../../src/core/dataset/metrics.ts";
import type { ManifestRow } from "../../../src/core/dataset/types.ts";

const manifestRow = (overrides: Partial<ManifestRow>): ManifestRow => ({
  path: "guest/train/person/1000-guest.jpg",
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
  staffArrivalSeconds: "",
  outcomeWeight: "",
  falseAlarm: "",
  sampleWeight: "",
  ...overrides,
});

describe("dataset metrics", () => {
  it("matches hand-computed confusion for person class", () => {
    const metrics = personMetrics(
      [
        ["person", "person"],
        ["empty", "person"],
        ["person", "empty"],
        ["empty", "empty"],
        ["person", "person"],
      ].map(([truth, pred]) => ({
        truth: truth === "person" ? "person" : "empty",
        pred: pred === "person" ? "person" : "empty",
        confidence: 1,
      })),
    );
    // tp 2, fp 1, tn 1, fn 1: precision 2/3, recall 2/3, f1 2/3, accuracy 3/5.
    expect(metrics.confusion).toEqual({ tp: 2, fp: 1, tn: 1, fn: 1 });
    expect(metrics.accuracy).toBeCloseTo(0.6);
    expect(metrics.precision).toBeCloseTo(2 / 3);
    expect(metrics.recall).toBeCloseTo(2 / 3);
    expect(metrics.f1).toBeCloseTo(2 / 3);
  });

  it("gives zero metrics for no pairs", () => {
    expect(personMetrics([])).toEqual({
      accuracy: 0,
      precision: 0,
      recall: 0,
      f1: 0,
      confusion: { tp: 0, fp: 0, tn: 0, fn: 0 },
    });
  });

  it("maps count-class rows to empty and person from the persons column", () => {
    const manifest = [
      manifestRow({ path: "a", class: "0", persons: 0 }),
      manifestRow({ path: "b", class: "1", persons: 1 }),
      manifestRow({ path: "c", class: "2+", persons: 4 }),
    ];
    const predictions = [
      { path: "a", class: "empty" as const, confidence: 0.8 },
      { path: "b", class: "person" as const, confidence: 0.8 },
      { path: "c", class: "empty" as const, confidence: 0.8 },
    ];
    expect(compareModelToTruth(manifest, predictions, "explicit")).toEqual([
      { truth: "empty", pred: "empty", confidence: 0.8 },
      { truth: "person", pred: "person", confidence: 0.8 },
      { truth: "person", pred: "empty", confidence: 0.8 },
    ]);
  });

  it("uses only human_explicit as ground truth by default, and human_implicit with human", () => {
    const manifest = [
      manifestRow({ path: "a", labelSource: "human_explicit", persons: 1 }),
      manifestRow({ path: "b", labelSource: "human_implicit", persons: 0, class: "empty" }),
      manifestRow({ path: "c", labelSource: "llm", persons: 1 }),
    ];
    const predictions = ["a", "b", "c"].map((path) => ({
      path,
      class: "person" as const,
      confidence: 0.9,
    }));
    expect(compareModelToTruth(manifest, predictions, "explicit")).toEqual([
      { truth: "person", pred: "person", confidence: 0.9 },
    ]);
    expect(compareModelToTruth(manifest, predictions, "human")).toHaveLength(2);
  });

  it("reports llm accuracy against human_explicit labels", () => {
    const manifest = [
      manifestRow({ persons: 0, class: "empty", llmPersons: 1 }),
      manifestRow({ path: "b", persons: 0, class: "empty", llmPersons: 0 }),
      manifestRow({ path: "c", llmPersons: "", llmConfidence: "" }),
    ];
    const metrics = personMetrics(compareLlmToTruth(manifest, "explicit"));
    expect(metrics.confusion).toEqual({ tp: 0, fp: 1, tn: 1, fn: 0 });
    expect(metrics.accuracy).toBe(0.5);
  });

  it("compares the model with the llm labels, also on rows without a human label", () => {
    const manifest = [
      manifestRow({ path: "a", labelSource: "llm", llmPersons: 2 }),
      manifestRow({ path: "b", labelSource: "llm", persons: 0, class: "empty", llmPersons: 0 }),
      manifestRow({ path: "c", llmPersons: "", llmConfidence: "" }),
    ];
    const predictions = [
      { path: "a", class: "person" as const, confidence: 0.7 },
      { path: "b", class: "person" as const, confidence: 0.6 },
      { path: "c", class: "person" as const, confidence: 0.9 },
    ];
    const metrics = personMetrics(compareModelToLlm(manifest, predictions));
    expect(metrics.confusion).toEqual({ tp: 1, fp: 1, tn: 0, fn: 0 });
    expect(metrics.precision).toBe(0.5);
    expect(metrics.recall).toBe(1);
  });
});
