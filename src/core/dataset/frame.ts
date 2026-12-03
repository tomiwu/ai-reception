import type { LlmStoredLabel } from "../labelMerge.ts";
import type { Zone } from "../zones.ts";
import type { AlertFeedback, ExportCropInput } from "./types.ts";

export type FrameExportRecord = {
  readonly frameId: string;
  readonly at: number;
  readonly crops: { readonly guest?: string; readonly staff?: string };
  readonly labels: ReadonlyArray<LlmStoredLabel>;
};

const ZONES: ReadonlyArray<Zone> = ["guest", "staff"];

const FALSE_ALARM_WEIGHT = 3;

// Person filter and local model labels are not teacher labels.
const llmLabelOf = (
  labels: ReadonlyArray<LlmStoredLabel>,
  zone: Zone,
): LlmStoredLabel | undefined => {
  const stored = labels.find((label) => label.zone === zone);
  return stored?.source === "person_filter" || stored?.source === "local" ? undefined : stored;
};

// One export crop per zone with a stored crop.
// The teacher label is the LLM label. A false-alarm report gives guest 0 with weight 3.
export const exportCropsForFrame = (
  frame: FrameExportRecord,
  alert: AlertFeedback | undefined,
  falseAlarms: ReadonlySet<string>,
): ReadonlyArray<ExportCropInput> =>
  ZONES.flatMap((zone): ReadonlyArray<ExportCropInput> => {
    if (frame.crops[zone] === undefined) {
      return [];
    }
    const llm = llmLabelOf(frame.labels, zone);
    const falseAlarm = zone === "guest" && falseAlarms.has(frame.frameId);
    if (llm === undefined && !falseAlarm) {
      return [];
    }
    return [
      {
        frameId: frame.frameId,
        at: frame.at,
        zone,
        mergedPersons: falseAlarm ? 0 : (llm?.persons ?? 0),
        labelSource: falseAlarm ? "human_explicit" : "llm",
        llmPersons: llm?.persons,
        llmConfidence: llm?.confidence,
        llmReused: llm?.reused,
        model: llm?.model,
        alert,
        falseAlarm,
        sampleWeight: falseAlarm ? FALSE_ALARM_WEIGHT : 1,
      },
    ];
  });
