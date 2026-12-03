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
  readonly split: DatasetSplit;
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

const isFalseAlarm = (row: ManifestRow): boolean => row.falseAlarm === "yes";

// The model score on false-alarm frames for each zone and split. The true class is empty.
// A frame without a prediction counts as wrong.
export const buildFalseAlarmEval = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
): ReadonlyArray<FalseAlarmEval> => {
  const classByPath = new Map(predictions.map((row) => [row.path, row.class]));
  return ZONES.flatMap((zone) =>
    SPLITS.flatMap((split) => {
      const rows = manifest.filter(
        (row) => row.zone === zone && row.split === split && isFalseAlarm(row),
      );
      if (rows.length === 0) {
        return [];
      }
      const correct = rows.filter((row) => classByPath.get(row.path) === "empty").length;
      return [{ zone, split, count: rows.length, modelAccuracy: correct / rows.length }];
    }),
  );
};

// One group for each zone and split that has manifest rows.
// The LLM label of a false-alarm frame is wrong, so model_vs_llm skips these frames.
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
      const modelLlm = compareModelToLlm(
        rows.filter((row) => !isFalseAlarm(row)),
        predictions,
      );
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

// Text tables: the metrics of each comparison, the agreement over the thresholds,
// and the model score on false-alarm frames when there are such frames.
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
  const falseAlarmRows = falseAlarms.map((row) => [
    row.zone,
    row.split,
    String(row.count),
    fixed(row.modelAccuracy),
  ]);
  return [
    table([
      ["zone", "split", "compare", "accuracy", "precision", "recall", "f1", "tp", "fp", "tn", "fn"],
      ...metricRows,
    ]),
    table([["zone", "split", "compare", "threshold", "count", "accuracy"], ...thresholdRows]),
    ...(falseAlarmRows.length === 0
      ? []
      : [table([["zone", "split", "false_alarms", "model_accuracy_empty"], ...falseAlarmRows])]),
  ].join("\n\n");
};
