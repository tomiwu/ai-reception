import { type HumanStoredLabel, type LlmStoredLabel, mergeZoneLabels } from "../labelMerge.ts";
import type { AlertFeedback, ExportCropInput } from "./types.ts";

export type FrameExportRecord = {
  readonly frameId: string;
  readonly at: number;
  readonly crops: { readonly guest?: string; readonly staff?: string };
  readonly labels: ReadonlyArray<LlmStoredLabel>;
};

// One export crop for each zone with a stored crop. The merged label of #32 gives the persons.
export const exportCropsForFrame = (
  frame: FrameExportRecord,
  human: ReadonlyArray<HumanStoredLabel>,
  alert: AlertFeedback | undefined,
): ReadonlyArray<ExportCropInput> =>
  mergeZoneLabels(
    frame.labels,
    human.filter((row) => row.frameId === frame.frameId),
  )
    .filter((merged) => frame.crops[merged.zone] !== undefined)
    .map((merged) => {
      const stored = frame.labels.find((label) => label.zone === merged.zone);
      const llm =
        stored?.source === "person_filter" || stored?.source === "local" ? undefined : stored;
      return {
        frameId: frame.frameId,
        at: frame.at,
        zone: merged.zone,
        mergedPersons: merged.persons,
        labelSource: merged.labelSource,
        llmPersons: llm?.persons,
        llmConfidence: llm?.confidence,
        llmReused: llm?.reused,
        model: llm?.model,
        alert,
      };
    });
