import { describe, expect, it } from "vitest";
import { buildManifestRows } from "../../../src/core/dataset/build.ts";
import { alertFeedbackByFrame, falseAlarmFrameIds } from "../../../src/core/dataset/feedback.ts";
import { exportCropsForFrame, type FrameExportRecord } from "../../../src/core/dataset/frame.ts";
import { shouldExportCrop } from "../../../src/core/dataset/select.ts";
import { splitForAt } from "../../../src/core/dataset/split.ts";
import type { ExportCropInput, ExportSelection } from "../../../src/core/dataset/types.ts";
import type { HumanStoredLabel } from "../../../src/core/labelMerge.ts";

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
  zone: "guest",
  mergedPersons: 1,
  llmPersons: 1,
  llmConfidence: 0.9,
  llmReused: false,
  model: "test-model",
  alert: undefined,
  ...overrides,
});

const human = (
  source: HumanStoredLabel["source"],
  persons: number,
  at: number,
): HumanStoredLabel => ({
  frameId: "5000",
  zone: "guest",
  verdict: "wrong",
  persons,
  by: "owner",
  source,
  channel: source === "human_explicit" ? "telegram" : "service",
  at,
});

const frame: FrameExportRecord = {
  frameId: "5000",
  at: 5_000,
  crops: { guest: "crops/5000-guest.jpg" },
  labels: [
    { zone: "guest", persons: 2, confidence: 0.8, model: "m1", reused: false, at: 5_000 },
    { zone: "staff", persons: 1, confidence: 0.9, model: "m1", reused: false, at: 5_000 },
  ],
};

const alert = { outcome: "useful", staffArrivalSeconds: 30, outcomeWeight: 1 } as const;

describe("export crops of a frame", () => {
  it("uses llm labels and a false-alarm override for guest 0", () => {
    const llmOnly = exportCropsForFrame(
      frame,
      [human("human_explicit", 0, 6_000)],
      alert,
      new Set(),
    );
    expect(llmOnly).toEqual([
      {
        frameId: "5000",
        at: 5_000,
        zone: "guest",
        mergedPersons: 2,
        labelSource: "llm",
        llmPersons: 2,
        llmConfidence: 0.8,
        llmReused: false,
        model: "m1",
        alert,
        falseAlarm: false,
        sampleWeight: 1,
      },
    ]);
    const override = exportCropsForFrame(
      frame,
      [human("human_explicit", 0, 6_000)],
      alert,
      new Set(["5000"]),
    );
    expect(override[0]).toMatchObject({
      mergedPersons: 0,
      labelSource: "human_explicit",
      falseAlarm: true,
      sampleWeight: 3,
    });
  });

  it("skips a zone without a stored crop", () => {
    expect(exportCropsForFrame(frame, [], undefined, new Set()).map((row) => row.zone)).toEqual([
      "guest",
    ]);
  });
});

describe("alert feedback from feedback.jsonl", () => {
  it("maps frame ids to the outcome, response time and weight, and skips other lines", () => {
    const line = (frameIds: ReadonlyArray<string>, extra: Record<string, unknown> = {}): string =>
      JSON.stringify({
        alertId: "visit-1000",
        frameIds,
        action: "outcome",
        source: "human_implicit",
        channel: "service",
        by: "service",
        at: 1000,
        ...extra,
      });
    const text = [
      line(["1", "2"], { outcome: "useful", staffArrivalSeconds: 90, outcomeWeight: 0.9 }),
      "not json",
      line(["4"], { outcome: "missed" }),
      line(["5"], { outcome: "unknown" }),
      // A later explicit press for the same frames does not hide the outcome.
      line(["1", "2"], { action: "coming", source: "human_explicit", channel: "telegram" }),
    ].join("\n");
    const useful = { outcome: "useful", staffArrivalSeconds: 90, outcomeWeight: 0.9 };
    expect([...alertFeedbackByFrame(text)]).toEqual([
      ["1", useful],
      ["2", useful],
      ["4", { outcome: "missed", staffArrivalSeconds: undefined, outcomeWeight: undefined }],
    ]);
    expect(alertFeedbackByFrame(undefined).size).toBe(0);
  });
});

describe("dataset export rows", () => {
  it("maps persons to count classes when the scheme is count", () => {
    const rows = buildManifestRows(
      [
        crop({
          at: 600_000,
          labelSource: "human_explicit",
          mergedPersons: 0,
          falseAlarm: true,
        }),
        crop({ at: 660_000, labelSource: "llm", mergedPersons: 1, llmConfidence: 0.9 }),
        crop({ at: 720_000, labelSource: "llm", mergedPersons: 3, llmConfidence: 0.95 }),
      ],
      baseSelection(),
      1,
      60_000,
      "count",
    );
    expect(rows.map((row) => row.class)).toEqual(["0", "1", "2+"]);
    expect(rows[2]?.path).toMatch(/\/2\+\//);
  });

  it("keeps false-alarm rows in train and test but not in val", () => {
    const input = crop({
      at: 600_000,
      labelSource: "human_explicit",
      mergedPersons: 0,
      llmPersons: 1,
      falseAlarm: true,
      sampleWeight: 3,
    });
    const selection = baseSelection();
    expect(shouldExportCrop(input, selection, "train")).toBe(true);
    expect(shouldExportCrop(input, selection, "test")).toBe(true);
    expect(shouldExportCrop(input, selection, "val")).toBe(false);
  });

  it("drops low confidence and reused llm rows", () => {
    const rows = buildManifestRows(
      [
        crop({ at: 600_000, labelSource: "llm", llmConfidence: 0.2 }),
        crop({ at: 660_000, labelSource: "llm", llmReused: true }),
      ],
      baseSelection(),
      1,
      60_000,
    );
    expect(rows).toHaveLength(0);
  });

  it("keeps only human_explicit with --human-only", () => {
    const rows = buildManifestRows(
      [
        crop({ at: 600_000, labelSource: "human_explicit" }),
        crop({ at: 1_200_000, labelSource: "llm", llmConfidence: 0.95 }),
        crop({ at: 1_800_000, labelSource: "human_implicit" }),
      ],
      { ...baseSelection(), humanOnly: true },
      1,
      60_000,
    );
    expect(rows.map((row) => row.labelSource)).toEqual(["human_explicit"]);
  });

  it("puts human_implicit in train by default, in val only on request, never in test", () => {
    const input = crop({ at: 600_000, labelSource: "human_implicit" });
    const selection = baseSelection();
    expect(shouldExportCrop(input, selection, "train")).toBe(true);
    expect(shouldExportCrop(input, selection, "val")).toBe(false);
    expect(shouldExportCrop(input, selection, "test")).toBe(false);
    const all = { ...selection, includeImplicitVal: true };
    expect(shouldExportCrop(input, all, "val")).toBe(true);
    expect(shouldExportCrop(input, all, "test")).toBe(false);
    const none = { ...selection, includeImplicitTrain: false };
    expect(shouldExportCrop(input, none, "train")).toBe(false);
  });

  it("keeps all llm crops in test blocks and puts no block in two splits", () => {
    const blockMs = 60_000;
    const crops = Array.from({ length: 200 }, (_, index) =>
      crop({ at: index * 20_000, labelSource: "llm" }),
    );
    const rows = buildManifestRows(crops, baseSelection(), 3, blockMs);
    expect(rows).toHaveLength(200);
    const splitOfBlock = new Map<number, string>();
    for (const row of rows) {
      const block = Math.floor(row.at / blockMs);
      expect(splitOfBlock.get(block) ?? row.split).toBe(row.split);
      splitOfBlock.set(block, row.split);
      expect(row.split).toBe(splitForAt(row.at, 3, blockMs));
    }
    expect(new Set(splitOfBlock.values())).toEqual(new Set(["train", "val", "test"]));
    const testLlm = rows.filter((row) => row.split === "test" && row.labelSource === "llm");
    expect(testLlm.length).toBeGreaterThan(0);
  });

  it("maps false-alarm rows in feedback.jsonl to frame ids", () => {
    const line = JSON.stringify({
      alertId: "visit-1000",
      frameIds: ["9", "10"],
      action: "false_alert",
      source: "human_explicit",
      channel: "telegram",
      by: "owner",
      at: 1000,
    });
    expect([...falseAlarmFrameIds(line)]).toEqual(["9", "10"]);
  });
});
