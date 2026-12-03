import { describe, expect, it } from "vitest";
import { shouldExportCrop } from "../../../src/core/dataset/select.ts";
import type { ExportCropInput, ExportSelection } from "../../../src/core/dataset/types.ts";

const selection = (): ExportSelection => ({
  zones: new Set(["guest"]),
  fromAt: 100,
  toAt: 200,
  minConfidence: 0.5,
  humanOnly: false,
  includeReused: false,
  includeImplicitTrain: false,
  includeImplicitVal: false,
});

const crop = (overrides: Partial<ExportCropInput>): ExportCropInput => ({
  frameId: "1",
  at: 150,
  zone: "guest",
  mergedPersons: 1,
  labelSource: "llm",
  llmPersons: 1,
  llmConfidence: 0.9,
  llmReused: false,
  model: "m1",
  alert: undefined,
  ...overrides,
});

describe("shouldExportCrop", () => {
  it("filters by zone and date", () => {
    expect(shouldExportCrop(crop({ zone: "staff" }), selection(), "train")).toBe(false);
    expect(shouldExportCrop(crop({ at: 50 }), selection(), "train")).toBe(false);
  });

  it("skips reused llm labels unless requested", () => {
    expect(shouldExportCrop(crop({ llmReused: true }), selection(), "train")).toBe(false);
    const withReused = { ...selection(), includeReused: true };
    expect(shouldExportCrop(crop({ llmReused: true }), withReused, "train")).toBe(true);
  });

  it("does not export person-filter labels", () => {
    expect(shouldExportCrop(crop({ labelSource: "person_filter" }), selection(), "train")).toBe(
      false,
    );
  });

  it("does not export local labels as teacher labels", () => {
    expect(shouldExportCrop(crop({ labelSource: "local" }), selection(), "train")).toBe(false);
  });
});
