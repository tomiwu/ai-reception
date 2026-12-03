import { describe, expect, it } from "vitest";
import {
  formatManifestCsv,
  MANIFEST_HEADER,
  parseManifestCsv,
  parsePredictionsCsv,
} from "../../../src/core/dataset/manifestCsv.ts";
import type { ManifestRow } from "../../../src/core/dataset/types.ts";

const row: ManifestRow = {
  path: "guest/train/person/1000-guest.jpg",
  zone: "guest",
  split: "train",
  class: "person",
  persons: 1,
  labelSource: "human_explicit",
  llmPersons: 1,
  llmConfidence: 0.8,
  model: "m1",
  at: 1000,
  frameId: "1000",
  alertOutcome: "useful",
  staffArrivalSeconds: 42.5,
  outcomeWeight: 0.94,
  falseAlarm: "",
  sampleWeight: "",
};

describe("manifest csv", () => {
  it("round-trips manifest rows", () => {
    const text = formatManifestCsv([row]);
    expect(text.split("\n")[0]).toBe(MANIFEST_HEADER);
    expect(parseManifestCsv(text)).toEqual([row]);
  });

  it("keeps empty llm columns empty, not zero", () => {
    const noLlm: ManifestRow = {
      ...row,
      llmPersons: "",
      llmConfidence: "",
      alertOutcome: "",
      staffArrivalSeconds: "",
      outcomeWeight: "",
      falseAlarm: "",
      sampleWeight: "",
    };
    expect(parseManifestCsv(formatManifestCsv([noLlm]))).toEqual([noLlm]);
  });

  it("round-trips a model name with a comma and a quote", () => {
    const odd: ManifestRow = { ...row, model: 'vision "lite", v2' };
    const text = formatManifestCsv([odd]);
    expect(text).toContain('"vision ""lite"", v2"');
    expect(parseManifestCsv(text)).toEqual([odd]);
  });

  it("skips rows with a bad number", () => {
    const text = `${MANIFEST_HEADER}\nguest/train/person/1-guest.jpg,guest,train,person,,llm,1,0.9,m1,1,1,\nguest/train/person/2-guest.jpg,guest,train,person,abc,llm,1,0.9,m1,2,2,\n`;
    expect(parseManifestCsv(text)).toEqual([]);
  });

  it("parses predictions and skips bad rows", () => {
    const text =
      "path,class,confidence\na.jpg,person,0.7\nb.jpg,cat,0.7\nc.jpg,empty,NaN\nd.jpg,empty,\n";
    expect(parsePredictionsCsv(text)).toEqual([
      { path: "a.jpg", class: "person", confidence: 0.7 },
    ]);
  });
});
