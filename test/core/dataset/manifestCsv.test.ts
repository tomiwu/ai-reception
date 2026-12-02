import { describe, expect, it } from "vitest";
import {
  formatManifestCsv,
  parseManifestCsv,
  parsePredictionsCsv,
} from "../../../src/core/dataset/manifestCsv.ts";

describe("manifest csv", () => {
  it("round-trips manifest rows", () => {
    const rows = [
      {
        path: "guest/train/person/1000-guest.jpg",
        zone: "guest" as const,
        split: "train" as const,
        class: "person" as const,
        persons: 1,
        labelSource: "human_explicit" as const,
        llmPersons: 1,
        llmConfidence: 0.8,
        model: "m1",
        at: 1000,
        frameId: "1000",
        alertOutcome: "useful" as const,
      },
    ];
    const parsed = parseManifestCsv(formatManifestCsv(rows));
    expect(parsed).toEqual(rows);
  });

  it("parses predictions", () => {
    const text = "path,class,confidence\na.jpg,person,0.7\n";
    expect(parsePredictionsCsv(text)).toEqual([
      { path: "a.jpg", class: "person", confidence: 0.7 },
    ]);
  });
});
