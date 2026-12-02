import { Schema } from "effect";

export const AlertSchema = Schema.Struct({
  alertId: Schema.NonEmptyString,
  startedAt: Schema.NonEmptyString,
  waitSeconds: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  reminders: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  acknowledgedBy: Schema.NullOr(Schema.NonEmptyString),
});

export type ClientAlert = Schema.Schema.Type<typeof AlertSchema>;

export const ClientStateEventSchema = Schema.Struct({
  state: Schema.Literals(["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"] as const),
  since: Schema.NonEmptyString,
  alert: Schema.NullOr(AlertSchema),
});

export type ClientStateEvent = Schema.Schema.Type<typeof ClientStateEventSchema>;

export const ClientAlertEndSchema = Schema.Struct({
  alertId: Schema.NonEmptyString,
  reason: Schema.Literals(["acknowledged", "served", "left", "dismissed"] as const),
  by: Schema.NullOr(Schema.NonEmptyString),
  at: Schema.NonEmptyString,
});

export const FeedbackBodySchema = Schema.Struct({
  action: Schema.Literals(["coming", "not_important", "false_alert"] as const),
  client: Schema.NonEmptyString,
  at: Schema.NonEmptyString,
});

export type FeedbackBody = Schema.Schema.Type<typeof FeedbackBodySchema>;

const isIsoInstant = (value: string): value is string => !Number.isNaN(Date.parse(value));

const isoInstant = Schema.String.pipe(
  Schema.refine(isIsoInstant, {
    message: "Expected an ISO-8601 time",
  }),
);

export const FeedbackBodyRequestSchema = Schema.Struct({
  action: FeedbackBodySchema.fields.action,
  client: FeedbackBodySchema.fields.client,
  at: isoInstant,
});
