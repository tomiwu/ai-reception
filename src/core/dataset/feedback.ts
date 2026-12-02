import { Option, Schema } from "effect";
import type { AlertOutcome } from "./types.ts";

const FeedbackRecordSchema = Schema.Struct({
  frameIds: Schema.optionalKey(Schema.Array(Schema.String)),
  outcome: Schema.optionalKey(Schema.Literals(["useful", "missed"] as const)),
});

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(FeedbackRecordSchema));

// Alert outcome of each frame from the text of `feedback.jsonl`. Bad lines are skipped.
export const alertOutcomeByFrame = (text: string | undefined): Map<string, AlertOutcome> => {
  const map = new Map<string, AlertOutcome>();
  for (const line of (text ?? "").split("\n")) {
    const record = Option.getOrUndefined(decodeLine(line.trim()));
    if (record?.outcome === undefined) {
      continue;
    }
    for (const frameId of record.frameIds ?? []) {
      map.set(frameId, record.outcome);
    }
  }
  return map;
};
