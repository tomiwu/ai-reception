import { Schema } from "effect";
import type { VisitState } from "./visit.ts";
import { resumeOpenVisit } from "./visit.ts";

const telegramMessageSchema = Schema.Struct({
  messageId: Schema.Int,
  hasPhoto: Schema.Boolean,
});

export const visitPersistedSchema = Schema.Struct({
  stateTag: Schema.Literals([
    "idle",
    "awaiting_staff_leave",
    "cooldown",
    "present",
    "waiting",
    "leaving",
  ] as const),
  visitId: Schema.optional(Schema.NonEmptyString),
  startedAt: Schema.optional(Schema.Number),
  lastGuestSeenAt: Schema.optional(Schema.Number),
  remindersSent: Schema.optional(Schema.Int),
  acknowledged: Schema.optional(Schema.Boolean),
  firstAlertSent: Schema.optional(Schema.Boolean),
  firstAlertAt: Schema.optional(Schema.Number),
  cameraStale: Schema.optional(Schema.Boolean),
  reminderNotBefore: Schema.optional(Schema.Number),
  waitingSince: Schema.optional(Schema.Number),
  cooldownUntil: Schema.optional(Schema.Number),
  cooldownGuestSince: Schema.optional(Schema.Number),
  telegramMessages: Schema.optional(Schema.Array(telegramMessageSchema)),
});

export type VisitPersisted = typeof visitPersistedSchema.Type;
export type PersistedTelegramMessage = typeof telegramMessageSchema.Type;

const openFieldsFrom = (value: VisitPersisted) => ({
  visitId: value.visitId ?? "visit-0",
  startedAt: value.startedAt ?? 0,
  lastGuestSeenAt: value.lastGuestSeenAt ?? value.startedAt ?? 0,
  remindersSent: value.remindersSent ?? 0,
  acknowledged: value.acknowledged ?? false,
  firstAlertSent: value.firstAlertSent ?? false,
  firstAlertAt: value.firstAlertAt,
  cameraStale: value.cameraStale ?? false,
  reminderNotBefore: value.reminderNotBefore,
});

const openPersisted = (
  state: Extract<VisitState, { readonly _tag: "Waiting" | "Leaving" }>,
  telegramMessages: ReadonlyArray<PersistedTelegramMessage> | undefined,
): VisitPersisted => ({
  stateTag: state._tag === "Waiting" ? "waiting" : "leaving",
  visitId: state.visitId,
  startedAt: state.startedAt,
  lastGuestSeenAt: state.lastGuestSeenAt,
  remindersSent: state.remindersSent,
  acknowledged: state.acknowledged,
  firstAlertSent: state.firstAlertSent,
  firstAlertAt: state.firstAlertAt,
  cameraStale: state.cameraStale,
  reminderNotBefore: state.reminderNotBefore,
  telegramMessages:
    telegramMessages === undefined || telegramMessages.length === 0
      ? undefined
      : [...telegramMessages],
});

export const encodeVisitState = (
  state: VisitState,
  telegramMessages: ReadonlyArray<PersistedTelegramMessage> | undefined,
): VisitPersisted => {
  switch (state._tag) {
    case "Idle":
      return { stateTag: "idle" };
    case "AwaitingStaffLeave":
      return { stateTag: "awaiting_staff_leave" };
    case "Cooldown":
      return {
        stateTag: "cooldown",
        cooldownUntil: state.until,
        cooldownGuestSince: state.guestSince,
      };
    case "Present":
      return {
        stateTag: "present",
        waitingSince: state.waitingSince,
      };
    case "Waiting":
    case "Leaving":
      return openPersisted(state, telegramMessages);
  }
};

export const decodeVisitState = (value: VisitPersisted): VisitState | undefined => {
  switch (value.stateTag) {
    case "idle":
      return { _tag: "Idle" };
    case "awaiting_staff_leave":
      return { _tag: "AwaitingStaffLeave" };
    case "cooldown":
      if (value.cooldownUntil === undefined) {
        return undefined;
      }
      return {
        _tag: "Cooldown",
        until: value.cooldownUntil,
        guestSince: value.cooldownGuestSince,
      };
    case "present":
      return { _tag: "Present", waitingSince: value.waitingSince };
    case "waiting":
    case "leaving":
      return resumeOpenVisit(openFieldsFrom(value));
  }
};

export const decodeVisitStateEffect = Schema.decodeUnknownEffect(visitPersistedSchema);
