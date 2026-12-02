import { Option, Schema } from "effect";
import { StoredFeedbackSchema } from "../feedback.ts";
import type { AlertFeedback } from "./types.ts";

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(StoredFeedbackSchema));

// The useful or missed outcome of each alert frame from the text of `feedback.jsonl`.
// Explicit feedback lines and bad lines are skipped.
export const alertFeedbackByFrame = (text: string | undefined): Map<string, AlertFeedback> => {
  const map = new Map<string, AlertFeedback>();
  for (const line of (text ?? "").split("\n")) {
    const record = Option.getOrUndefined(decodeLine(line.trim()));
    if (record?.outcome !== "useful" && record?.outcome !== "missed") {
      continue;
    }
    const feedback: AlertFeedback = {
      outcome: record.outcome,
      staffArrivalSeconds: record.staffArrivalSeconds,
      outcomeWeight: record.outcomeWeight,
    };
    for (const frameId of record.frameIds) {
      map.set(frameId, feedback);
    }
  }
  return map;
};
