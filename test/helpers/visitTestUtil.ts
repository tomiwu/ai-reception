import { Duration, Effect, Stream } from "effect";
import type { VisitInput, VisitSettings, VisitState } from "../../src/core/visit.ts";

export const defaultVisitSettings: VisitSettings = {
  waitMs: 10_000,
  visitGoneMs: 180_000,
  reopenCooldownMs: 120_000,
  reminderMs: 60_000,
  maxReminders: 5,
};

// Short gone time for legacy table tests that used EMPTY_SECONDS 15.
export const testVisitSettings: VisitSettings = {
  ...defaultVisitSettings,
  visitGoneMs: 15_000,
};

type OpenFields = {
  readonly visitId: string;
  readonly startedAt: number;
  readonly lastGuestSeenAt: number;
  readonly remindersSent?: number;
  readonly acknowledged?: boolean;
  readonly firstAlertSent?: boolean;
  readonly firstAlertAt?: number;
  readonly cameraStale?: boolean;
  readonly reminderNotBefore?: number;
};

const openFields = (fields: OpenFields) => ({
  visitId: fields.visitId,
  startedAt: fields.startedAt,
  lastGuestSeenAt: fields.lastGuestSeenAt,
  remindersSent: fields.remindersSent ?? 0,
  acknowledged: fields.acknowledged ?? false,
  firstAlertSent: fields.firstAlertSent ?? false,
  firstAlertAt: fields.firstAlertAt,
  cameraStale: fields.cameraStale ?? false,
  reminderNotBefore: fields.reminderNotBefore,
});

export const waitingState = (fields: OpenFields): VisitState => ({
  _tag: "Waiting",
  ...openFields(fields),
});

export const leavingState = (fields: OpenFields): VisitState => ({
  _tag: "Leaving",
  ...openFields(fields),
});

export const firstAlert = (at: number): VisitInput => ({ _tag: "FirstAlertSent", at });

/** Wakes the visit scheduler after the first Telegram alert in reception tests. */
export const testFirstAlertStream = (at: number): Stream.Stream<VisitInput> =>
  Stream.fromEffect(Effect.sleep(Duration.millis(at + 1)).pipe(Effect.as(firstAlert(at))));
