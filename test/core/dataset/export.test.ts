import { describe, expect, it } from "vitest";
import { buildManifestRows } from "../../../src/core/dataset/build.ts";
import { shouldExportCrop } from "../../../src/core/dataset/select.ts";
import type { ExportCropInput, ExportSelection } from "../../../src/core/dataset/types.ts";

const baseSelection = (): ExportSelection => ({
  zones: new Set(["guest", "staff"]),
  fromAt: undefined,
  toAt: undefined,
  minConfidence: 0.5,
  humanOnly: false,
  includeReused: false,
  includeImplicitTrain: true,
  includeImplicitVal: false,
});

const crop = (
  overrides: Partial<ExportCropInput> & Pick<ExportCropInput, "at" | "labelSource">,
): ExportCropInput => ({
  frameId: String(overrides.at),
  at: overrides.at,
  zone: "guest",
  cropRel: `crops/${overrides.at}-guest.jpg`,
  mergedPersons: overrides.mergedPersons ?? 1,
  labelSource: overrides.labelSource,
  llmPersons: overrides.llmPersons ?? 1,
  llmConfidence: overrides.llmConfidence ?? 0.9,
  llmReused: overrides.llmReused ?? false,
  model: overrides.model ?? "test-model",
  alertOutcome: overrides.alertOutcome,
});

describe("dataset export rows", () => {
  it("uses human_explicit over llm persons in the manifest", () => {
    const rows = buildManifestRows(
      [
        crop({
          at: 600_000,
          labelSource: "human_explicit",
          mergedPersons: 0,
          llmPersons: 2,
        }),
      ],
      baseSelection(),
      1,
      60_000,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.persons).toBe(0);
    expect(rows[0]?.labelSource).toBe("human_explicit");
    expect(rows[0]?.class).toBe("empty");
  });

  it("drops low confidence llm rows", () => {
    const rows = buildManifestRows(
      [
        crop({
          at: 600_000,
          labelSource: "llm",
          llmConfidence: 0.2,
          mergedPersons: 1,
        }),
      ],
      baseSelection(),
      1,
      60_000,
    );
    expect(rows).toHaveLength(0);
  });

  it("keeps human_explicit with --human-only", () => {
    const selection = { ...baseSelection(), humanOnly: true };
    const rows = buildManifestRows(
      [
        crop({ at: 600_000, labelSource: "human_explicit", mergedPersons: 1 }),
        crop({ at: 1_200_000, labelSource: "llm", llmConfidence: 0.95, mergedPersons: 1 }),
      ],
      selection,
      1,
      60_000,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.labelSource).toBe("human_explicit");
  });

  it("does not export human_implicit to the test split", () => {
    const input = crop({
      at: 12_600_000,
      labelSource: "human_implicit",
      mergedPersons: 1,
    });
    expect(shouldExportCrop(input, baseSelection(), "test")).toBe(false);
    expect(shouldExportCrop(input, baseSelection(), "train")).toBe(true);
  });

  it("allows human_implicit in train when enabled", () => {
    const input = crop({ at: 600_000, labelSource: "human_implicit", mergedPersons: 1 });
    const rows = buildManifestRows([input], baseSelection(), 1, 60_000);
    if (rows.length === 1) {
      expect(rows[0]?.split).not.toBe("test");
    }
    expect(shouldExportCrop(input, baseSelection(), "train")).toBe(true);
  });
});
