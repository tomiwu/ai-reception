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

export type ThresholdRow = {
  readonly threshold: number;
  readonly count: number;
  readonly accuracy: number;
};

type Prediction = { readonly class: DatasetClass; readonly confidence: number };

export const DEFAULT_THRESHOLDS: ReadonlyArray<number> = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95];

const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);

const manifestTruthClass = (row: ManifestRow): DatasetClass =>
  row.class === "empty" || row.class === "person" ? row.class : personsToClass(row.persons);

const humanTruth =
  (truth: TruthMode) =>
  (row: ManifestRow): DatasetClass | undefined =>
    row.labelSource === "human_explicit" ||
    (truth === "human" && row.labelSource === "human_implicit")
      ? manifestTruthClass(row)
      : undefined;

const llmPrediction = (row: ManifestRow): Prediction | undefined =>
  row.llmPersons === "" || row.llmConfidence === ""
    ? undefined
    : { class: personsToClass(row.llmPersons), confidence: row.llmConfidence };

const modelPrediction = (predictions: ReadonlyArray<PredictionRow>) => {
  const byPath = new Map(predictions.map((row) => [row.path, row]));
  return (row: ManifestRow): Prediction | undefined => byPath.get(row.path);
};

// Rows without a reference class or without a prediction are skipped.
const compare = (
  manifest: ReadonlyArray<ManifestRow>,
  reference: (row: ManifestRow) => DatasetClass | undefined,
  predict: (row: ManifestRow) => Prediction | undefined,
): ReadonlyArray<ComparedRow> =>
  manifest.flatMap((row) => {
    const truth = reference(row);
    const pred = predict(row);
    return truth === undefined || pred === undefined
      ? []
      : [{ truth, pred: pred.class, confidence: pred.confidence }];
  });

export const compareModelToTruth = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
  truth: TruthMode,
): ReadonlyArray<ComparedRow> => compare(manifest, humanTruth(truth), modelPrediction(predictions));

export const compareModelToLlm = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
): ReadonlyArray<ComparedRow> =>
  compare(manifest, (row) => llmPrediction(row)?.class, modelPrediction(predictions));

export const compareLlmToTruth = (
  manifest: ReadonlyArray<ManifestRow>,
  truth: TruthMode,
): ReadonlyArray<ComparedRow> => compare(manifest, humanTruth(truth), llmPrediction);

// Metrics of the class `person`.
export const personMetrics = (pairs: ReadonlyArray<ComparedRow>): ClassMetrics => {
  const confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (const { truth, pred } of pairs) {
    const positive = pred === "person";
    const key = truth === "person" ? (positive ? "tp" : "fn") : positive ? "fp" : "tn";
    confusion[key] += 1;
  }
  const precision = ratio(confusion.tp, confusion.tp + confusion.fp);
  const recall = ratio(confusion.tp, confusion.tp + confusion.fn);
  return {
    accuracy: ratio(confusion.tp + confusion.tn, pairs.length),
    precision,
    recall,
    f1: ratio(2 * precision * recall, precision + recall),
    confusion,
  };
};

// Accuracy of the rows with a confidence at or above each threshold.
export const thresholdAgreement = (
  compared: ReadonlyArray<ComparedRow>,
  thresholds: ReadonlyArray<number> = DEFAULT_THRESHOLDS,
): ReadonlyArray<ThresholdRow> =>
  thresholds.map((threshold) => {
    const picked = compared.filter((row) => row.confidence >= threshold);
    const correct = picked.filter((row) => row.truth === row.pred).length;
    return { threshold, count: picked.length, accuracy: ratio(correct, picked.length) };
  });
