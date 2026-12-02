import type { DatasetSplit, ExportCropInput, ExportSelection } from "./types.ts";

const inRange = (at: number, selection: ExportSelection): boolean =>
  (selection.fromAt === undefined || at >= selection.fromAt) &&
  (selection.toAt === undefined || at <= selection.toAt);

// Weak labels never go into the test split.
const implicitAllowed = (split: DatasetSplit, selection: ExportSelection): boolean =>
  split === "train"
    ? selection.includeImplicitTrain
    : split === "val" && selection.includeImplicitVal;

export const shouldExportCrop = (
  crop: ExportCropInput,
  selection: ExportSelection,
  split: DatasetSplit,
): boolean => {
  if (!selection.zones.has(crop.zone) || !inRange(crop.at, selection)) {
    return false;
  }
  switch (crop.labelSource) {
    case "human_explicit":
      return true;
    case "human_implicit":
      return !selection.humanOnly && implicitAllowed(split, selection);
    case "llm":
      return (
        !selection.humanOnly &&
        crop.llmConfidence !== undefined &&
        crop.llmConfidence >= selection.minConfidence &&
        (crop.llmReused !== true || selection.includeReused)
      );
    case "person_filter":
      return false;
    default:
      return false;
  }
};
