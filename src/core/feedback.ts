import { Schema } from "effect";

export const FeedbackActionSchema = Schema.Literals([
  "coming",
  "not_important",
  "false_alert",
  "correct_alert",
  "outcome",
] as const);

export type FeedbackAction = Schema.Schema.Type<typeof FeedbackActionSchema>;

export const FeedbackSourceSchema = Schema.Literals(["human_explicit", "human_implicit"] as const);

export type FeedbackSource = Schema.Schema.Type<typeof FeedbackSourceSchema>;

export const FeedbackChannelSchema = Schema.Literals([
  "telegram",
  "bar_app",
  "dashboard",
  "service",
] as const);

export type FeedbackChannel = Schema.Schema.Type<typeof FeedbackChannelSchema>;

export const FeedbackOutcomeSchema = Schema.Literals(["useful", "missed", "unknown"] as const);

export type FeedbackOutcome = Schema.Schema.Type<typeof FeedbackOutcomeSchema>;

export const StoredFeedbackSchema = Schema.Struct({
  alertId: Schema.String,
  frameIds: Schema.Array(Schema.String),
  action: FeedbackActionSchema,
  source: FeedbackSourceSchema,
  channel: FeedbackChannelSchema,
  by: Schema.String,
  at: Schema.Number,
  outcome: Schema.optionalKey(FeedbackOutcomeSchema),
  staffArrivalSeconds: Schema.optionalKey(Schema.Number),
  outcomeWeight: Schema.optionalKey(Schema.Number),
});

export type StoredFeedback = Schema.Schema.Type<typeof StoredFeedbackSchema>;

export type OutcomeWeightCurve = {
  readonly windowSeconds: number;
  readonly fullSeconds: number;
  readonly minWeight: number;
};

export const defaultOutcomeWeightCurve = (windowSeconds: number): OutcomeWeightCurve => ({
  windowSeconds,
  fullSeconds: 60,
  minWeight: 0.2,
});

// Weight 1.0 until fullSeconds, then linear down to minWeight at windowSeconds.
export const outcomeWeight = (staffArrivalSeconds: number, curve: OutcomeWeightCurve): number => {
  if (staffArrivalSeconds <= curve.fullSeconds) {
    return 1;
  }
  if (staffArrivalSeconds >= curve.windowSeconds) {
    return curve.minWeight;
  }
  const span = curve.windowSeconds - curve.fullSeconds;
  const t = (staffArrivalSeconds - curve.fullSeconds) / span;
  return 1 - t * (1 - curve.minWeight);
};

export const alertStartFromId = (alertId: string): number | undefined => {
  const prefix = "visit-";
  if (!alertId.startsWith(prefix)) {
    return undefined;
  }
  const value = Number(alertId.slice(prefix.length));
  return Number.isFinite(value) ? value : undefined;
};
