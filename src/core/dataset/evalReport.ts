import {
  compareLlmToTruth,
  comparePredictions,
  confusionFromPairs,
  DEFAULT_THRESHOLDS,
  thresholdAgreement,
} from "./metrics.ts";
import type { ManifestRow, PredictionRow, TruthMode } from "./types.ts";
import type { Zone } from "../zones.ts";
import type { DatasetSplit } from "./types.ts";

export type GroupedEval = {
  readonly zone: Zone;
  readonly split: DatasetSplit;
  readonly modelVsHuman: ReturnType<typeof confusionFromPairs>;
  readonly llmVsHuman: ReturnType<typeof confusionFromPairs>;
  readonly thresholdAgreement: ReturnType<typeof thresholdAgreement>;
};

const zones = (manifest: ReadonlyArray<ManifestRow>): ReadonlyArray<Zone> => {
  const set = new Set<Zone>();
  for (const row of manifest) {
    set.add(row.zone);
  }
  return [...set].sort();
};

const splits = (manifest: ReadonlyArray<ManifestRow>): ReadonlyArray<DatasetSplit> => {
  const set = new Set<DatasetSplit>();
  for (const row of manifest) {
    set.add(row.split);
  }
  return [...set].sort();
};

export const buildGroupedEval = (
  manifest: ReadonlyArray<ManifestRow>,
  predictions: ReadonlyArray<PredictionRow>,
  truth: TruthMode,
): ReadonlyArray<GroupedEval> => {
  const groups: Array<GroupedEval> = [];
  for (const zone of zones(manifest)) {
    for (const split of splits(manifest)) {
      const filter = (row: ManifestRow) => row.zone === zone && row.split === split;
      const modelPairs = comparePredictions(manifest, predictions, truth, filter);
      const llmPairs = compareLlmToTruth(manifest, truth, filter);
      groups.push({
        zone,
        split,
        modelVsHuman: confusionFromPairs(
          modelPairs.map((row) => ({ truth: row.truth, pred: row.pred })),
        ),
        llmVsHuman: confusionFromPairs(llmPairs),
        thresholdAgreement: thresholdAgreement(modelPairs, [...DEFAULT_THRESHOLDS]),
      });
    }
  }
  return groups;
};
