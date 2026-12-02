import { Schema } from "effect";

const count = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const isoTime = Schema.String.pipe(
  Schema.refine((value: string): value is string => !Number.isNaN(Date.parse(value)), {
    message: "Expected an ISO-8601 time",
  }),
);

export const AlertSchema = Schema.Struct({
  alertId: Schema.NonEmptyString,
  startedAt: isoTime,
  waitSeconds: count,
  reminders: count,
  acknowledgedBy: Schema.NullOr(Schema.NonEmptyString),
});

export type ClientAlert = Schema.Schema.Type<typeof AlertSchema>;

export const ClientStateEventSchema = Schema.Struct({
  state: Schema.Literals(["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"]),
  since: isoTime,
  alert: Schema.NullOr(AlertSchema),
});

export type ClientStateEvent = Schema.Schema.Type<typeof ClientStateEventSchema>;

export const ClientAlertEndSchema = Schema.Struct({
  alertId: Schema.NonEmptyString,
  reason: Schema.Literals(["acknowledged", "served", "left", "dismissed"]),
  by: Schema.NullOr(Schema.NonEmptyString),
  at: isoTime,
});

export type ClientAlertEnd = Schema.Schema.Type<typeof ClientAlertEndSchema>;

export const FeedbackBodySchema = Schema.Struct({
  action: Schema.Literals(["coming", "not_important", "false_alert"]),
  client: Schema.NonEmptyString,
  at: isoTime,
});

export type FeedbackBody = Schema.Schema.Type<typeof FeedbackBodySchema>;
