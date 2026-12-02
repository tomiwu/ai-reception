import type { DatasetSplit, ExportCropInput, ExportSelection } from "./types.ts";

const inRange = (at: number, fromAt: number | undefined, toAt: number | undefined): boolean => {
  if (fromAt !== undefined && at < fromAt) {
    return false;
  }
  if (toAt !== undefined && at > toAt) {
    return false;
  }
  return true;
};

const implicitAllowed = (split: DatasetSplit, selection: ExportSelection): boolean =>
  split === "train"
    ? selection.includeImplicitTrain
    : split === "val"
      ? selection.includeImplicitVal
      : false;

export const shouldExportCrop = (
  crop: ExportCropInput,
  selection: ExportSelection,
  split: DatasetSplit,
): boolean => {
  if (!selection.zones.has(crop.zone)) {
    return false;
  }
  if (!inRange(crop.at, selection.fromAt, selection.toAt)) {
    return false;
  }

  if (selection.humanOnly) {
    return crop.labelSource === "human_explicit";
  }

  if (crop.labelSource === "human_explicit") {
    return true;
  }

  if (crop.labelSource === "human_implicit") {
    if (!implicitAllowed(split, selection)) {
      return false;
    }
    return true;
  }

  const confidence = crop.llmConfidence;
  if (confidence === undefined || confidence < selection.minConfidence) {
    return false;
  }
  if (crop.llmReused === true && !selection.includeReused) {
    return false;
  }
  return crop.labelSource === "llm";
};
