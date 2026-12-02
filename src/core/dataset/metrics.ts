import { personsToClass } from "./class.ts";
import type { DatasetClass, ManifestRow, PredictionRow, TruthMode } from "./types.ts";

export type ConfusionCounts = {
  readonly tp: number;
  readonly fp: number;
  readonly tn: number;
  readonly fn: number;
};

export type ClassMetrics = {
  readonly accuracy: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly confusion: ConfusionCounts;
};

export type ComparedRow = {
  readonly truth: DatasetClass;
  readonly pred: DatasetClass;
  readonly confidence: number;
};

const emptyConfusion = (): ConfusionCounts => ({ tp: 0, fp: 0, tn: 0, fn: 0 });

export const addPair = (counts: ConfusionCounts, truth: DatasetClass, pred: DatasetClass) => {
  const positive = truth === "person";
  const predicted = pred === "person";
  if (positive && predicted) {
    return { ...counts, tp: counts.tp + 1 };
  }
  if (!positive && predicted) {
    return { ...counts, fp: counts.fp + 1 };
  }
  if (positive && !predicted) {
    return { ...counts, fn: counts.fn + 1 };
  }
  return { ...counts, tn: counts.tn + 1 };
};

export const metricsForPerson = (confusion: ConfusionCounts): ClassMetrics => {
  const total = confusion.tp + confusion.fp + confusion.tn + confusion.fn;
  const accuracy = total === 0 ? 0 : (confusion.tp + confusion.tn) / total;
  const precisionDenom = confusion.tp + confusion.fp;
  const recallDenom = confusion.tp + confusion.fn;
  const precision = precisionDenom === 0 ? 0 : confusion.tp / precisionDenom;
  const recall = recallDenom === 0 ? 0 : confusion.tp / recallDenom;
  const f1Denom = precision + recall;
  const f1 = f1Denom === 0 ? 0 : (2 * precision * recall) / f1Denom;
  return { accuracy, precision, recall, f1, confusion };
};

export const isGroundTruthRow = (row: ManifestRow, truth: TruthMode): boolean => {
  if (truth === "explicit") {
    return row.labelSource === "human_explicit";
  }
  return row.labelSource === "human_explicit" || row.labelSource === "human_implicit";
};

export const truthClass = (row: ManifestRow): DatasetClass => personsToClass(row.persons);

export const llmClass = (row: ManifestRow): DatasetClass | undefined => {
  if (row.llmPersons === "") {
    return undefined;
  }
  return personsToClass(row.llmPersons);
};

export const comparePredictions = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
  truth: TruthMode,
  filter?: (row: ManifestRow) => boolean,
): ReadonlyArray<ComparedRow> => {
  const byPath = new Map(predictions.map((row) => [row.path, row]));
  const compared: Array<ComparedRow> = [];
  for (const row of manifest) {
    if (filter !== undefined && !filter(row)) {
      continue;
    }
    if (!isGroundTruthRow(row, truth)) {
      continue;
    }
    const pred = byPath.get(row.path);
    if (pred === undefined) {
      continue;
    }
    compared.push({
      truth: truthClass(row),
      pred: pred.class,
      confidence: pred.confidence,
    });
  }
  return compared;
};

export const compareLlmToTruth = (
  manifest: ReadonlyArray<ManifestRow>,
  truth: TruthMode,
  filter?: (row: ManifestRow) => boolean,
): ReadonlyArray<{ readonly truth: DatasetClass; readonly pred: DatasetClass }> => {
  const compared: Array<{ truth: DatasetClass; pred: DatasetClass }> = [];
  for (const row of manifest) {
    if (filter !== undefined && !filter(row)) {
      continue;
    }
    if (!isGroundTruthRow(row, truth)) {
      continue;
    }
    const pred = llmClass(row);
    if (pred === undefined) {
      continue;
    }
    compared.push({ truth: truthClass(row), pred });
  }
  return compared;
};

export const confusionFromPairs = (
  pairs: ReadonlyArray<{ readonly truth: DatasetClass; readonly pred: DatasetClass }>,
): ClassMetrics => {
  let counts = emptyConfusion();
  for (const pair of pairs) {
    counts = addPair(counts, pair.truth, pair.pred);
  }
  return metricsForPerson(counts);
};

export const thresholdAgreement = (
  compared: ReadonlyArray<ComparedRow>,
  thresholds: ReadonlyArray<number>,
): ReadonlyArray<{
  readonly threshold: number;
  readonly count: number;
  readonly accuracy: number;
}> => {
  const rows: Array<{ threshold: number; count: number; accuracy: number }> = [];
  for (const threshold of thresholds) {
    const picked = compared.filter((row) => row.confidence >= threshold);
    let correct = 0;
    for (const row of picked) {
      if (row.truth === row.pred) {
        correct += 1;
      }
    }
    const accuracy = picked.length === 0 ? 0 : correct / picked.length;
    rows.push({ threshold, count: picked.length, accuracy });
  }
  return rows;
};

export const DEFAULT_THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95] as const;
