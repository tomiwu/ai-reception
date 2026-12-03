import { classForPersons } from "./class.ts";
import { shouldExportCrop } from "./select.ts";
import { splitForAt } from "./split.ts";
import type { ExportClassScheme, ExportCropInput, ExportSelection, ManifestRow } from "./types.ts";

export const exportFileName = (frameId: string, zone: string): string => `${frameId}-${zone}.jpg`;

export const buildManifestRows = (
  crops: ReadonlyArray<ExportCropInput>,
  selection: ExportSelection,
  seed: number,
  blockMs: number,
  classScheme: ExportClassScheme = "binary",
): ReadonlyArray<ManifestRow> => {
  const rows: Array<ManifestRow> = [];
  for (const crop of crops) {
    const split = splitForAt(crop.at, seed, blockMs);
    if (!shouldExportCrop(crop, selection, split)) {
      continue;
    }
    const className = classForPersons(crop.mergedPersons, classScheme);
    rows.push({
      path: `${crop.zone}/${split}/${className}/${exportFileName(crop.frameId, crop.zone)}`,
      zone: crop.zone,
      split,
      class: className,
      persons: crop.mergedPersons,
      labelSource: crop.labelSource,
      llmPersons: crop.llmPersons ?? "",
      llmConfidence: crop.llmConfidence ?? "",
      model: crop.model ?? "",
      at: crop.at,
      frameId: crop.frameId,
      alertOutcome: crop.alert?.outcome ?? "",
      staffArrivalSeconds: crop.alert?.staffArrivalSeconds ?? "",
      outcomeWeight: crop.alert?.outcomeWeight ?? "",
      falseAlarm: crop.falseAlarm === true ? "yes" : "",
      sampleWeight: crop.sampleWeight ?? "",
    });
  }
  return rows.sort((left, right) => left.at - right.at || left.path.localeCompare(right.path));
};
