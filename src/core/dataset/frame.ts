import type { HumanStoredLabel, LlmStoredLabel } from "../labelMerge.ts";
import type { Zone } from "../zones.ts";
import type { AlertFeedback, ExportCropInput } from "./types.ts";

export type FrameExportRecord = {
  readonly frameId: string;
  readonly at: number;
  readonly crops: { readonly guest?: string; readonly staff?: string };
  readonly labels: ReadonlyArray<LlmStoredLabel>;
};

const llmLabelOf = (
  labels: ReadonlyArray<LlmStoredLabel>,
  zone: Zone,
): LlmStoredLabel | undefined => {
  const stored = labels.find((label) => label.zone === zone);
  if (stored === undefined) {
    return undefined;
  }
  if (stored.source === "person_filter" || stored.source === "local") {
    return undefined;
  }
  return stored;
};

// One export crop per zone with a stored crop.
// The teacher label is the LLM label. A false-alarm report gives guest 0 with weight 3.
export const exportCropsForFrame = (
  frame: FrameExportRecord,
  _human: ReadonlyArray<HumanStoredLabel>,
  alert: AlertFeedback | undefined,
  falseAlarms: ReadonlySet<string>,
): ReadonlyArray<ExportCropInput> => {
  const zones: Array<Zone> = ["guest", "staff"];
  const crops: Array<ExportCropInput> = [];
  for (const zone of zones) {
    if (frame.crops[zone] === undefined) {
      continue;
    }
    const falseAlarm = zone === "guest" && falseAlarms.has(frame.frameId);
    if (falseAlarm) {
      const llm = llmLabelOf(frame.labels, zone);
      crops.push({
        frameId: frame.frameId,
        at: frame.at,
        zone,
        mergedPersons: 0,
        labelSource: "human_explicit",
        llmPersons: llm?.persons,
        llmConfidence: llm?.confidence,
        llmReused: llm?.reused,
        model: llm?.model,
        alert,
        falseAlarm: true,
        sampleWeight: 3,
      });
      continue;
    }
    const llm = llmLabelOf(frame.labels, zone);
    if (llm === undefined) {
      continue;
    }
    crops.push({
      frameId: frame.frameId,
      at: frame.at,
      zone,
      mergedPersons: llm.persons,
      labelSource: "llm",
      llmPersons: llm.persons,
      llmConfidence: llm.confidence,
      llmReused: llm.reused,
      model: llm.model,
      alert,
      falseAlarm: false,
      sampleWeight: 1,
    });
  }
  return crops;
};
