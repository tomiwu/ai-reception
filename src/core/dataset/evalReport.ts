import type { Zone } from "../zones.ts";
import {
  type ClassMetrics,
  compareLlmToTruth,
  compareModelToLlm,
  compareModelToTruth,
  personMetrics,
  type ThresholdRow,
  thresholdAgreement,
} from "./metrics.ts";
import type { DatasetSplit, ManifestRow, PredictionRow, TruthMode } from "./types.ts";

export type FalseAlarmEval = {
  readonly zone: Zone;
  readonly count: number;
  readonly modelAccuracy: number;
};

export type GroupedEval = {
  readonly zone: Zone;
  readonly split: DatasetSplit;
  readonly modelVsHuman: ClassMetrics;
  readonly modelVsLlm: ClassMetrics;
  readonly llmVsHuman: ClassMetrics;
  readonly thresholdsVsHuman: ReadonlyArray<ThresholdRow>;
  readonly thresholdsVsLlm: ReadonlyArray<ThresholdRow>;
};

const ZONES: ReadonlyArray<Zone> = ["guest", "staff"];
const SPLITS: ReadonlyArray<DatasetSplit> = ["train", "val", "test"];

// The model score on rows that Tomasz marked as a false alarm (guest should be empty).
export const buildFalseAlarmEval = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
): ReadonlyArray<FalseAlarmEval> => {
  const byPath = new Map(predictions.map((row) => [row.path, row]));
  return ZONES.flatMap((zone) => {
    const rows = manifest.filter((row) => row.zone === zone && row.falseAlarm === "yes");
    if (rows.length === 0) {
      return [];
    }
    let correct = 0;
    for (const row of rows) {
      const pred = byPath.get(row.path);
      if (pred?.class === "empty") {
        correct += 1;
      }
    }
    return [{ zone, count: rows.length, modelAccuracy: correct / rows.length }];
  });
};

// One group for each zone and split that has manifest rows.
export const buildGroupedEval = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
  truth: TruthMode,
): ReadonlyArray<GroupedEval> =>
  ZONES.flatMap((zone) =>
    SPLITS.flatMap((split) => {
      const rows = manifest.filter((row) => row.zone === zone && row.split === split);
      if (rows.length === 0) {
        return [];
      }
      const modelHuman = compareModelToTruth(rows, predictions, truth);
      const modelLlm = compareModelToLlm(rows, predictions);
      return [
        {
          zone,
          split,
          modelVsHuman: personMetrics(modelHuman),
          modelVsLlm: personMetrics(modelLlm),
          llmVsHuman: personMetrics(compareLlmToTruth(rows, truth)),
          thresholdsVsHuman: thresholdAgreement(modelHuman),
          thresholdsVsLlm: thresholdAgreement(modelLlm),
        },
      ];
    }),
  );

const table = (rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
};

const fixed = (value: number): string => value.toFixed(4);

// Two text tables: the metrics of each comparison, then the agreement over the thresholds.
export const formatFalseAlarmTable = (rows: ReadonlyArray<FalseAlarmEval>): string => {
  if (rows.length === 0) {
    return "false_alarm_frames: none";
  }
  return table([
    ["zone", "count", "model_accuracy_empty"],
    ...rows.map((row) => [row.zone, String(row.count), fixed(row.modelAccuracy)]),
  ]);
};

export const formatEvalTable = (
  groups: ReadonlyArray<GroupedEval>,
  falseAlarms: ReadonlyArray<FalseAlarmEval> = [],
): string => {
  const metricRows = groups.flatMap((group) =>
    (
      [
        ["model_vs_human", group.modelVsHuman],
        ["model_vs_llm", group.modelVsLlm],
        ["llm_vs_human", group.llmVsHuman],
      ] as const
    ).map(([name, metrics]) => [
      group.zone,
      group.split,
      name,
      fixed(metrics.accuracy),
      fixed(metrics.precision),
      fixed(metrics.recall),
      fixed(metrics.f1),
      String(metrics.confusion.tp),
      String(metrics.confusion.fp),
      String(metrics.confusion.tn),
      String(metrics.confusion.fn),
    ]),
  );
  const thresholdRows = groups.flatMap((group) =>
    (
      [
        ["model_vs_human", group.thresholdsVsHuman],
        ["model_vs_llm", group.thresholdsVsLlm],
      ] as const
    ).flatMap(([name, rows]) =>
      rows.map((row) => [
        group.zone,
        group.split,
        name,
        row.threshold.toFixed(2),
        String(row.count),
        fixed(row.accuracy),
      ]),
    ),
  );
  const main = [
    table([
      ["zone", "split", "compare", "accuracy", "precision", "recall", "f1", "tp", "fp", "tn", "fn"],
      ...metricRows,
    ]),
    table([["zone", "split", "compare", "threshold", "count", "accuracy"], ...thresholdRows]),
  ].join("\n\n");
  const extra = formatFalseAlarmTable(falseAlarms);
  return falseAlarms.length === 0 ? main : `${main}\n\n${extra}`;
};
