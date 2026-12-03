import { describe, expect, it } from "vitest";
import {
  buildFalseAlarmEval,
  buildGroupedEval,
  formatEvalTable,
} from "../../../src/core/dataset/evalReport.ts";
import type { ManifestRow } from "../../../src/core/dataset/types.ts";

const row = (overrides: Partial<ManifestRow>): ManifestRow => ({
  path: "guest/train/person/1000-guest.jpg",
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
  staffArrivalSeconds: "",
  outcomeWeight: "",
  falseAlarm: "",
  sampleWeight: "",
  ...overrides,
});

describe("eval report", () => {
  const manifest = [
    row({ path: "a", persons: 1, llmPersons: 0 }),
    row({ path: "b", persons: 0, class: "empty", llmPersons: 0 }),
    row({ path: "c", split: "test", labelSource: "llm", llmPersons: 1 }),
  ];
  const predictions = [
    { path: "a", class: "person" as const, confidence: 0.95 },
    { path: "b", class: "empty" as const, confidence: 0.6 },
    { path: "c", class: "empty" as const, confidence: 0.55 },
  ];

  it("builds one group for each zone and split with rows", () => {
    const groups = buildGroupedEval(manifest, predictions, "explicit");
    expect(groups.map((group) => `${group.zone}/${group.split}`)).toEqual([
      "guest/train",
      "guest/test",
    ]);
    const train = groups[0];
    expect(train?.modelVsHuman.accuracy).toBe(1);
    expect(train?.llmVsHuman.accuracy).toBe(0.5);
    // Model says person on a, the LLM says empty: one false positive against the LLM.
    expect(train?.modelVsLlm.confusion).toEqual({ tp: 0, fp: 1, tn: 1, fn: 0 });
    expect(train?.thresholdsVsHuman.find((item) => item.threshold === 0.9)).toEqual({
      threshold: 0.9,
      count: 1,
      accuracy: 1,
    });
    const test = groups[1];
    expect(test?.modelVsHuman.confusion).toEqual({ tp: 0, fp: 0, tn: 0, fn: 0 });
    expect(test?.modelVsLlm.confusion).toEqual({ tp: 0, fp: 0, tn: 0, fn: 1 });
  });

  it("reports model accuracy on false-alarm frames for each split", () => {
    const falseAlarm = { falseAlarm: "yes", class: "empty", persons: 0, llmPersons: 1 } as const;
    const manifest = [
      row({ ...falseAlarm, path: "fa1", split: "test" }),
      row({ ...falseAlarm, path: "fa2", split: "test" }),
      row({ ...falseAlarm, path: "fa3", split: "train" }),
    ];
    const predictions = [
      { path: "fa1", class: "empty" as const, confidence: 0.9 },
      { path: "fa2", class: "person" as const, confidence: 0.8 },
      { path: "fa3", class: "empty" as const, confidence: 0.8 },
    ];
    const falseAlarms = buildFalseAlarmEval(manifest, predictions);
    expect(falseAlarms).toEqual([
      { zone: "guest", split: "train", count: 1, modelAccuracy: 1 },
      { zone: "guest", split: "test", count: 2, modelAccuracy: 0.5 },
    ]);
    const groups = buildGroupedEval(manifest, predictions, "explicit");
    expect(groups.map((group) => group.modelVsLlm.confusion)).toEqual([
      { tp: 0, fp: 0, tn: 0, fn: 0 },
      { tp: 0, fp: 0, tn: 0, fn: 0 },
    ]);
    expect(formatEvalTable(groups, falseAlarms)).toContain("guest  test   2             0.5000");
    expect(formatEvalTable(groups)).not.toContain("model_accuracy_empty");
  });

  it("formats a metrics table and a threshold table", () => {
    const text = formatEvalTable(buildGroupedEval(manifest, predictions, "explicit"));
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^zone\s+split\s+compare\s+accuracy\s+precision/);
    expect(lines[1]).toMatch(/^guest\s+train\s+model_vs_human\s+1\.0000/);
    expect(text).toContain("threshold");
    expect(text).toMatch(/guest\s+test\s+model_vs_llm\s+0\.50\s+1\s+0\.0000/);
  });
});
