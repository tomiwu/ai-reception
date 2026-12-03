import { describe, expect, it } from "vitest";
import { buildSummary } from "../../../src/core/dataset/summary.ts";
import type { ManifestRow } from "../../../src/core/dataset/types.ts";

const row = (overrides: Partial<ManifestRow>): ManifestRow => ({
  path: overrides.path ?? "guest/train/person/1000-guest.jpg",
  zone: overrides.zone ?? "guest",
  split: overrides.split ?? "train",
  class: overrides.class ?? "person",
  persons: overrides.persons ?? 1,
  labelSource: overrides.labelSource ?? "llm",
  llmPersons: 1,
  llmConfidence: 0.9,
  model: overrides.model ?? "m1",
  at: overrides.at ?? 1_000,
  frameId: "1000",
  alertOutcome: "",
  staffArrivalSeconds: "",
  outcomeWeight: "",
  falseAlarm: "",
  sampleWeight: "",
  ...overrides,
});

describe("dataset summary", () => {
  it("counts by zone, split, class and source", () => {
    const summary = buildSummary([
      row({ labelSource: "human_explicit" }),
      row({ path: "guest/val/empty/1001-guest.jpg", split: "val", class: "empty", persons: 0 }),
    ]);
    expect(summary.total).toBe(2);
    expect(summary.byZoneSplitClass).toEqual([
      ["guest:train:class=person", 1],
      ["guest:val:class=empty", 1],
    ]);
    expect(summary.byZoneSplitSource).toEqual([
      ["guest:train:source=human_explicit", 1],
      ["guest:val:source=llm", 1],
    ]);
    expect(summary.models).toEqual(["m1"]);
  });
});
