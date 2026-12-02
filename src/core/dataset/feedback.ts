import { Option, Schema } from "effect";
import { StoredFeedbackSchema } from "../feedback.ts";
import type { AlertOutcome } from "./types.ts";

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(StoredFeedbackSchema));

export type FrameFeedbackMeta = {
  readonly alertOutcome: AlertOutcome | undefined;
  readonly staffArrivalSeconds: number | undefined;
  readonly outcomeWeight: number | undefined;
};

// Alert outcome of each frame from the text of `feedback.jsonl`. Bad lines are skipped.
export const feedbackByFrame = (text: string | undefined): Map<string, FrameFeedbackMeta> => {
  const map = new Map<string, FrameFeedbackMeta>();
  for (const line of (text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const record = Option.getOrUndefined(decodeLine(trimmed));
    if (record === undefined) {
      continue;
    }
    const outcome =
      record.outcome === "useful" || record.outcome === "missed" ? record.outcome : undefined;
    const meta: FrameFeedbackMeta = {
      alertOutcome: outcome,
      staffArrivalSeconds: record.staffArrivalSeconds,
      outcomeWeight: record.outcomeWeight,
    };
    for (const frameId of record.frameIds) {
      map.set(frameId, meta);
    }
  }
  return map;
};

export const alertOutcomeByFrame = (text: string | undefined): Map<string, AlertOutcome> => {
  const map = new Map<string, AlertOutcome>();
  for (const [frameId, meta] of feedbackByFrame(text)) {
    if (meta.alertOutcome !== undefined) {
      map.set(frameId, meta.alertOutcome);
    }
  }
  return map;
};
