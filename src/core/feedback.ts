import { Schema } from "effect";

export const FeedbackActionSchema = Schema.Literals([
  "coming",
  "not_important",
  "false_alert",
  "correct_alert",
  "outcome",
] as const);

export type FeedbackAction = Schema.Schema.Type<typeof FeedbackActionSchema>;

export const FeedbackChannelSchema = Schema.Literals([
  "telegram",
  "bar_app",
  "dashboard",
  "service",
] as const);

export type FeedbackChannel = Schema.Schema.Type<typeof FeedbackChannelSchema>;

// One line of `feedback.jsonl`. The label store and the data set export share it.
export const StoredFeedbackSchema = Schema.Struct({
  alertId: Schema.String,
  frameIds: Schema.Array(Schema.String),
  action: FeedbackActionSchema,
  source: Schema.Literals(["human_explicit", "human_implicit"] as const),
  channel: FeedbackChannelSchema,
  by: Schema.String,
  at: Schema.Number,
  outcome: Schema.optionalKey(Schema.Literals(["useful", "missed", "unknown"] as const)),
  staffArrivalSeconds: Schema.optionalKey(Schema.Number),
  outcomeWeight: Schema.optionalKey(Schema.Number),
});

export type StoredFeedback = Schema.Schema.Type<typeof StoredFeedbackSchema>;

export type OutcomeWeightCurve = {
  readonly windowSeconds: number;
  readonly fullSeconds: number;
  readonly minWeight: number;
};

// Weight 1 until `fullSeconds`, then linear down to `minWeight` at `windowSeconds`.
export const outcomeWeight = (staffArrivalSeconds: number, curve: OutcomeWeightCurve): number => {
  const span = curve.windowSeconds - curve.fullSeconds;
  if (staffArrivalSeconds <= curve.fullSeconds || span <= 0) {
    return 1;
  }
  const t = Math.min(1, (staffArrivalSeconds - curve.fullSeconds) / span);
  return 1 - t * (1 - curve.minWeight);
};

// The alert id is `visit-<start time in ms>`.
export const alertStartFromId = (alertId: string): number | undefined => {
  const match = /^visit-(\d+)$/.exec(alertId);
  return match?.[1] === undefined ? undefined : Number(match[1]);
};
