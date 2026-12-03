import type { DatasetSplit, ExportCropInput, ExportSelection } from "./types.ts";

const inRange = (at: number, selection: ExportSelection): boolean =>
  (selection.fromAt === undefined || at >= selection.fromAt) &&
  (selection.toAt === undefined || at <= selection.toAt);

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
  if (crop.falseAlarm === true) {
    return split === "train" || split === "test";
  }
  switch (crop.labelSource) {
    case "human_explicit":
      return selection.humanOnly;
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
    case "local":
      return false;
  }
};
