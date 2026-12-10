import { Option, Schema } from "effect";
import { resumeOpenVisit, type VisitState } from "./visit.ts";

const telegramMessageSchema = Schema.Struct({
  messageId: Schema.Int,
  hasPhoto: Schema.Boolean,
});

// The content of `<DATA_DIR>/visit-state.json`.
const visitPersistedSchema = Schema.Struct({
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
  reminderNotBefore: Schema.optional(Schema.Number),
  waitingSince: Schema.optional(Schema.Number),
  cooldownUntil: Schema.optional(Schema.Number),
  cooldownGuestSince: Schema.optional(Schema.Number),
  telegramMessages: Schema.optional(Schema.Array(telegramMessageSchema)),
});

type VisitPersisted = typeof visitPersistedSchema.Type;
export type PersistedTelegramMessage = typeof telegramMessageSchema.Type;

const encodeVisitState = (
  state: VisitState,
  telegramMessages: ReadonlyArray<PersistedTelegramMessage>,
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
      return { stateTag: "present", waitingSince: state.waitingSince };
    case "Waiting":
    case "Leaving":
      return {
        stateTag: state._tag === "Waiting" ? "waiting" : "leaving",
        visitId: state.visitId,
        startedAt: state.startedAt,
        lastGuestSeenAt: state.lastGuestSeenAt,
        remindersSent: state.remindersSent,
        acknowledged: state.acknowledged,
        firstAlertSent: state.firstAlertSent,
        firstAlertAt: state.firstAlertAt,
        reminderNotBefore: state.reminderNotBefore,
        telegramMessages: telegramMessages.length === 0 ? undefined : [...telegramMessages],
      };
  }
};

// Returns undefined when the file does not describe a valid state.
// An open visit resumes in `Leaving`. The camera signal starts again after a restart,
// thus the visit starts with `cameraStale` false.
const decodeVisitState = (value: VisitPersisted): VisitState | undefined => {
  switch (value.stateTag) {
    case "idle":
      return { _tag: "Idle" };
    case "awaiting_staff_leave":
      return { _tag: "AwaitingStaffLeave" };
    case "cooldown":
      return value.cooldownUntil === undefined
        ? undefined
        : { _tag: "Cooldown", until: value.cooldownUntil, guestSince: value.cooldownGuestSince };
    case "present":
      return { _tag: "Present", waitingSince: value.waitingSince };
    case "waiting":
    case "leaving": {
      const { visitId, startedAt, lastGuestSeenAt } = value;
      if (visitId === undefined || startedAt === undefined || lastGuestSeenAt === undefined) {
        return undefined;
      }
      return resumeOpenVisit({
        visitId,
        startedAt,
        lastGuestSeenAt,
        remindersSent: value.remindersSent ?? 0,
        acknowledged: value.acknowledged ?? false,
        firstAlertSent: value.firstAlertSent ?? false,
        firstAlertAt: value.firstAlertAt,
        cameraStale: false,
        reminderNotBefore: value.reminderNotBefore,
      });
    }
  }
};

export type LoadedVisitState = {
  readonly state: VisitState;
  readonly telegramMessages: ReadonlyArray<PersistedTelegramMessage>;
};

export const visitStateFileText = (
  state: VisitState,
  telegramMessages: ReadonlyArray<PersistedTelegramMessage>,
): string => `${JSON.stringify(encodeVisitState(state, telegramMessages))}\n`;

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(visitPersistedSchema));

// Returns undefined when the text is not a valid visit state file.
export const parseVisitStateFile = (text: string): LoadedVisitState | undefined => {
  const value = Option.getOrUndefined(decodeFile(text));
  const state = value === undefined ? undefined : decodeVisitState(value);
  return value === undefined || state === undefined
    ? undefined
    : { state, telegramMessages: value.telegramMessages ?? [] };
};
