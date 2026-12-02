import { mergeZoneLabels, type HumanStoredLabel, type MergedZoneLabel } from "../labelMerge.ts";
import type { Zone } from "../zones.ts";
import type { AlertOutcome, ExportCropInput } from "./types.ts";

export type FrameExportRecord = {
  readonly frameId: string;
  readonly at: number;
  readonly crops: { readonly guest?: string; readonly staff?: string };
  readonly llmLabels: ReadonlyArray<{
    readonly zone: Zone;
    readonly persons: number;
    readonly confidence: number;
    readonly model: string;
    readonly reused: boolean;
    readonly at: number;
  }>;
};

export const mergedLabelsForFrame = (
  frame: FrameExportRecord,
  human: ReadonlyArray<HumanStoredLabel>,
): ReadonlyArray<MergedZoneLabel> =>
  mergeZoneLabels(
    frame.llmLabels.map((label) => ({ ...label })),
    human.filter((row) => row.frameId === frame.frameId),
  );

export const exportCropsForFrame = (
  frame: FrameExportRecord,
  merged: ReadonlyArray<MergedZoneLabel>,
  alertOutcome: AlertOutcome | undefined,
): ReadonlyArray<ExportCropInput> => {
  const rows: Array<ExportCropInput> = [];
  for (const zoneLabel of merged) {
    const cropRel = frame.crops[zoneLabel.zone];
    if (cropRel === undefined) {
      continue;
    }
    const llm = frame.llmLabels.find((label) => label.zone === zoneLabel.zone);
    rows.push({
      frameId: frame.frameId,
      at: frame.at,
      zone: zoneLabel.zone,
      cropRel,
      mergedPersons: zoneLabel.persons,
      labelSource: zoneLabel.labelSource,
      llmPersons: llm?.persons,
      llmConfidence: llm?.confidence,
      llmReused: llm?.reused,
      model: llm?.model ?? zoneLabel.model,
      alertOutcome,
    });
  }
  return rows;
};
