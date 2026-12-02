import { personsToClass } from "./class.ts";
import { splitForAt } from "./split.ts";
import { shouldExportCrop } from "./select.ts";
import type { ExportCropInput, ExportSelection, ManifestRow } from "./types.ts";

export const exportFileName = (frameId: string, zone: string): string => `${frameId}-${zone}.jpg`;

export const exportRelativePath = (
  zone: string,
  split: string,
  className: string,
  fileName: string,
): string => `${zone}/${split}/${className}/${fileName}`;

export const buildManifestRows = (
  crops: ReadonlyArray<ExportCropInput>,
  selection: ExportSelection,
  seed: number,
  blockMs: number,
): ReadonlyArray<ManifestRow> => {
  const rows: Array<ManifestRow> = [];
  for (const crop of crops) {
    const split = splitForAt(crop.at, seed, blockMs);
    if (!shouldExportCrop(crop, selection, split)) {
      continue;
    }
    const className = personsToClass(crop.mergedPersons);
    const fileName = exportFileName(crop.frameId, crop.zone);
    rows.push({
      path: exportRelativePath(crop.zone, split, className, fileName),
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
      alertOutcome: crop.alertOutcome ?? "",
    });
  }
  rows.sort((left, right) => left.at - right.at || left.path.localeCompare(right.path));
  return rows;
};
