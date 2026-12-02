import { Option, Schema } from "effect";
import type { AlertOutcome } from "./types.ts";

const FeedbackRecordSchema = Schema.Struct({
  alertId: Schema.optionalKey(Schema.String),
  frameIds: Schema.optionalKey(Schema.Array(Schema.String)),
  action: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.Literals(["useful", "missed"] as const)),
  at: Schema.optionalKey(Schema.Finite),
});

export type FeedbackRecord = Schema.Schema.Type<typeof FeedbackRecordSchema>;

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(FeedbackRecordSchema));

export const parseFeedbackJsonl = (text: string | undefined): ReadonlyArray<FeedbackRecord> => {
  if (text === undefined) {
    return [];
  }
  const rows: Array<FeedbackRecord> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const decoded = decodeLine(trimmed);
    if (Option.isSome(decoded)) {
      rows.push(decoded.value);
    }
  }
  return rows;
};

export const alertOutcomeByFrame = (
  records: ReadonlyArray<FeedbackRecord>,
): Map<string, AlertOutcome> => {
  const map = new Map<string, AlertOutcome>();
  for (const record of records) {
    const outcome = record.outcome;
    if (outcome === undefined) {
      continue;
    }
    const frameIds = record.frameIds ?? [];
    for (const frameId of frameIds) {
      map.set(frameId, outcome);
    }
  }
  return map;
};
