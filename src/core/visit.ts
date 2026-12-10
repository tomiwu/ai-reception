export type VisitSettings = {
  readonly waitMs: number;
  readonly visitGoneMs: number;
  readonly reopenCooldownMs: number;
  readonly reminderMs: number;
  readonly maxReminders: number;
};

// Guest and staff zone occupancy. Both zones occupied is the state `SERVING`.
// Without `STAFF_ZONE`, `staff` is always false.
export type Occupancy = {
  readonly guest: boolean;
  readonly staff: boolean;
  readonly at: number;
};

export type VisitInput =
  | (Occupancy & { readonly _tag: "Occupancy" })
  | { readonly _tag: "Tick"; readonly now: number }
  | {
      readonly _tag: "Acknowledge";
      readonly visitId: string;
      readonly by: string;
    }
  | {
      readonly _tag: "Dismiss";
      readonly visitId: string;
      readonly by: string;
      readonly reason?: "false_alarm";
    }
  | { readonly _tag: "CameraStale"; readonly at: number }
  | { readonly _tag: "CameraOk"; readonly at: number }
  | { readonly _tag: "FirstAlertSent"; readonly at: number };

export type OpenVisitFields = {
  readonly visitId: string;
  readonly startedAt: number;
  readonly lastGuestSeenAt: number;
  readonly remindersSent: number;
  readonly acknowledged: boolean;
  readonly firstAlertSent: boolean;
  readonly firstAlertAt: number | undefined;
  readonly cameraStale: boolean;
  readonly reminderNotBefore: number | undefined;
};

export type VisitState =
  | { readonly _tag: "Idle" }
  // After staff closed the visit, until the staff zone becomes empty.
  | { readonly _tag: "AwaitingStaffLeave" }
  | { readonly _tag: "Cooldown"; readonly until: number; readonly guestSince: number | undefined }
  | { readonly _tag: "Present"; readonly waitingSince: number | undefined }
  | ({ readonly _tag: "Waiting" } & OpenVisitFields)
  | ({ readonly _tag: "Leaving" } & OpenVisitFields);

export type Command =
  | {
      readonly _tag: "SendWaitMessage";
      readonly visitId: string;
      readonly startedAt: number;
    }
  | {
      readonly _tag: "SendReminder";
      readonly visitId: string;
      readonly n: number;
      readonly waitedSeconds: number;
    }
  | {
      readonly _tag: "EditMessage";
      readonly visitId: string;
      readonly kind: "coming" | "camera_unavailable" | "false_alarm";
      readonly by?: string;
    }
  | {
      readonly _tag: "SendEventReply";
      readonly visitId: string;
      readonly kind: "staff_came" | "guest_left";
      readonly atMillis: number;
      readonly waitedSeconds: number;
    }
  // The visit is closed. Its message buttons do not work after this.
  | { readonly _tag: "EndVisit"; readonly visitId: string };

export type StepResult = {
  readonly state: VisitState;
  readonly commands: ReadonlyArray<Command>;
};

type OpenVisit = Extract<VisitState, { readonly _tag: "Waiting" | "Leaving" }>;
type WaitingVisit = Extract<VisitState, { readonly _tag: "Waiting" }>;
type Cooldown = Extract<VisitState, { readonly _tag: "Cooldown" }>;

const idle: VisitState = { _tag: "Idle" };
const awaitingStaffLeave: VisitState = { _tag: "AwaitingStaffLeave" };

const stay = (state: VisitState): StepResult => ({ state, commands: [] });

const visitIdFor = (startedAt: number): string => `visit-${startedAt}`;

const present = (waitingSince: number | undefined): VisitState => ({
  _tag: "Present",
  waitingSince,
});

export const isOpenVisit = (state: VisitState): state is OpenVisit =>
  state._tag === "Waiting" || state._tag === "Leaving";

// While the guest stays, the occupancy does not change. A tick at this interval moves
// `lastGuestSeenAt` forward. Thus the saved visit is recent enough after a restart.
const guestSeenRefreshMs = (settings: VisitSettings): number => settings.visitGoneMs / 3;

export const acceptsReminder = (state: VisitState, visitId: string): boolean =>
  state._tag === "Waiting" &&
  state.visitId === visitId &&
  state.firstAlertSent &&
  !state.acknowledged &&
  !state.cameraStale;

// Reminders count from the first alert of the visit.
const nextReminderAt = (settings: VisitSettings, state: OpenVisit): number | undefined => {
  if (
    !state.firstAlertSent ||
    state.acknowledged ||
    state.cameraStale ||
    state.remindersSent >= settings.maxReminders
  ) {
    return undefined;
  }
  return (
    state.reminderNotBefore ??
    (state.firstAlertAt ?? state.startedAt) + (state.remindersSent + 1) * settings.reminderMs
  );
};

const withReminder = (settings: VisitSettings, state: WaitingVisit, now: number): StepResult => {
  const dueAt = nextReminderAt(settings, state);
  if (dueAt === undefined || now < dueAt) {
    return stay(state);
  }
  const n = state.remindersSent + 1;
  const reminderNotBefore =
    state.reminderNotBefore === undefined ? undefined : now + settings.reminderMs;
  return {
    state: { ...state, remindersSent: n, reminderNotBefore },
    commands: [
      {
        _tag: "SendReminder",
        visitId: state.visitId,
        n,
        waitedSeconds: now - state.startedAt,
      },
    ],
  };
};

// After a pause (no guest or no camera), a reminder that became due in the pause
// moves to one step after `at`. Thus there is no burst of missed reminders.
const resumeReminders = (
  settings: VisitSettings,
  state: WaitingVisit,
  at: number,
): WaitingVisit => {
  const dueAt = nextReminderAt(settings, state);
  return dueAt !== undefined && at >= dueAt
    ? { ...state, reminderNotBefore: at + settings.reminderMs }
    : state;
};

const maybeStartWaiting = (
  settings: VisitSettings,
  waitingSince: number | undefined,
  now: number,
): StepResult => {
  if (waitingSince === undefined || now - waitingSince < settings.waitMs) {
    return stay(present(waitingSince));
  }
  const startedAt = waitingSince + settings.waitMs;
  const visitId = visitIdFor(startedAt);
  return {
    state: {
      _tag: "Waiting",
      visitId,
      startedAt,
      lastGuestSeenAt: now,
      remindersSent: 0,
      acknowledged: false,
      firstAlertSent: false,
      firstAlertAt: undefined,
      cameraStale: false,
      reminderNotBefore: undefined,
    },
    commands: [{ _tag: "SendWaitMessage", visitId, startedAt }],
  };
};

const eventReply = (state: OpenVisit, kind: "staff_came" | "guest_left", at: number): Command => ({
  _tag: "SendEventReply",
  visitId: state.visitId,
  kind,
  atMillis: at,
  waitedSeconds: Math.max(0, Math.floor((at - state.startedAt) / 1_000)),
});

const staffClose = (state: OpenVisit, at: number): StepResult => ({
  state: awaitingStaffLeave,
  commands: [eventReply(state, "staff_came", at), { _tag: "EndVisit", visitId: state.visitId }],
});

// "Guest left" goes out only when the visit had a first alert.
const closeGone = (state: OpenVisit, now: number): StepResult => ({
  state: idle,
  commands: [
    ...(state.firstAlertSent ? [eventReply(state, "guest_left", now)] : []),
    { _tag: "EndVisit", visitId: state.visitId },
  ],
});

// In the cooldown, a guest opens a visit only after `visitGoneMs` with no gap.
// After the cooldown, with no guest in the zone, the normal wait rule applies again.
const cooldownStep = (settings: VisitSettings, state: Cooldown, now: number): StepResult => {
  if (state.guestSince === undefined) {
    return stay(now < state.until ? state : idle);
  }
  if (now - state.guestSince < settings.visitGoneMs) {
    return stay(state);
  }
  return maybeStartWaiting(settings, now - settings.waitMs, now);
};

const onCooldownOccupancy = (
  settings: VisitSettings,
  state: Cooldown,
  guest: boolean,
  at: number,
): StepResult => {
  if (!guest) {
    return stay(at < state.until ? { ...state, guestSince: undefined } : idle);
  }
  if (state.guestSince !== undefined) {
    return cooldownStep(settings, state, at);
  }
  return stay(at < state.until ? { ...state, guestSince: at } : present(at));
};

const onOccupancy = (
  settings: VisitSettings,
  state: VisitState,
  { guest, staff, at }: Occupancy,
): StepResult => {
  switch (state._tag) {
    case "Idle":
      return stay(guest ? present(staff ? undefined : at) : idle);
    case "Present":
      return guest
        ? maybeStartWaiting(settings, staff ? undefined : (state.waitingSince ?? at), at)
        : stay(idle);
    // The cooldown starts when the staff zone becomes empty. When staff comes back
    // (also a short staff flicker), the cooldown starts again after staff leaves.
    case "AwaitingStaffLeave":
      if (staff) {
        return stay(state);
      }
      return stay({
        _tag: "Cooldown",
        until: at + settings.reopenCooldownMs,
        guestSince: guest ? at : undefined,
      });
    case "Cooldown":
      return staff ? stay(awaitingStaffLeave) : onCooldownOccupancy(settings, state, guest, at);
    case "Waiting":
    case "Leaving":
      if (!guest) {
        // The guest was in the zone until this change. The gone time starts here.
        return stay(
          state._tag === "Waiting" ? { ...state, _tag: "Leaving", lastGuestSeenAt: at } : state,
        );
      }
      if (staff) {
        return staffClose(state, at);
      }
      return state._tag === "Waiting"
        ? withReminder(settings, { ...state, lastGuestSeenAt: at }, at)
        : stay(resumeReminders(settings, { ...state, _tag: "Waiting", lastGuestSeenAt: at }, at));
  }
};

const onTick = (settings: VisitSettings, state: VisitState, now: number): StepResult => {
  switch (state._tag) {
    case "Idle":
    case "AwaitingStaffLeave":
      return stay(state);
    case "Cooldown":
      return cooldownStep(settings, state, now);
    case "Present":
      return maybeStartWaiting(settings, state.waitingSince, now);
    case "Waiting":
      return withReminder(settings, { ...state, lastGuestSeenAt: now }, now);
    case "Leaving":
      return now - state.lastGuestSeenAt < settings.visitGoneMs
        ? stay(state)
        : closeGone(state, now);
  }
};

const onCameraStale = (state: VisitState): StepResult => {
  if (!isOpenVisit(state) || state.cameraStale) {
    return stay(state);
  }
  return {
    state: { ...state, cameraStale: true },
    commands: [{ _tag: "EditMessage", visitId: state.visitId, kind: "camera_unavailable" }],
  };
};

const onCameraOk = (settings: VisitSettings, state: VisitState, at: number): StepResult => {
  if (!isOpenVisit(state) || !state.cameraStale) {
    return stay(state);
  }
  return stay(
    state._tag === "Waiting"
      ? resumeReminders(settings, { ...state, cameraStale: false }, at)
      : { ...state, cameraStale: false },
  );
};

// The first alert can go out in a guest gap (a Gemini retry). The visit keeps its state.
const onFirstAlertSent = (state: VisitState, at: number): StepResult =>
  isOpenVisit(state) && !state.firstAlertSent
    ? stay({ ...state, firstAlertSent: true, firstAlertAt: at })
    : stay(state);

// The open visit that a button press can answer: the same visit, not answered before.
const answerable = (state: VisitState, visitId: string): state is OpenVisit =>
  isOpenVisit(state) && state.visitId === visitId && !state.acknowledged;

// After "I am coming" or "False alarm": edit the alert and close the visit.
// Thus the visit gets no "staff came" or "guest left" message.
const editAndEnd = (edit: Extract<Command, { readonly _tag: "EditMessage" }>): StepResult => ({
  state: idle,
  commands: [edit, { _tag: "EndVisit", visitId: edit.visitId }],
});

const onAcknowledge = (state: VisitState, visitId: string, by: string): StepResult =>
  answerable(state, visitId)
    ? editAndEnd({ _tag: "EditMessage", visitId, kind: "coming", by })
    : stay(state);

const onDismiss = (
  state: VisitState,
  input: Extract<VisitInput, { readonly _tag: "Dismiss" }>,
): StepResult => {
  if (!answerable(state, input.visitId)) {
    return stay(state);
  }
  return input.reason === "false_alarm"
    ? editAndEnd({ _tag: "EditMessage", visitId: input.visitId, kind: "false_alarm" })
    : stay({ ...state, acknowledged: true });
};

export const step = (settings: VisitSettings, state: VisitState, input: VisitInput): StepResult => {
  switch (input._tag) {
    case "Occupancy":
      return onOccupancy(settings, state, input);
    case "Tick":
      return onTick(settings, state, input.now);
    case "Acknowledge":
      return onAcknowledge(state, input.visitId, input.by);
    case "Dismiss":
      return onDismiss(state, input);
    case "CameraStale":
      return onCameraStale(state);
    case "CameraOk":
      return onCameraOk(settings, state, input.at);
    case "FirstAlertSent":
      return onFirstAlertSent(state, input.at);
  }
};

export const nextWakeUp = (settings: VisitSettings, state: VisitState): number | undefined => {
  switch (state._tag) {
    case "Idle":
    case "AwaitingStaffLeave":
      return undefined;
    case "Cooldown":
      return state.guestSince === undefined ? state.until : state.guestSince + settings.visitGoneMs;
    case "Present":
      return state.waitingSince === undefined ? undefined : state.waitingSince + settings.waitMs;
    case "Waiting": {
      const refreshAt = state.lastGuestSeenAt + guestSeenRefreshMs(settings);
      return Math.min(nextReminderAt(settings, state) ?? refreshAt, refreshAt);
    }
    case "Leaving":
      return state.lastGuestSeenAt + settings.visitGoneMs;
  }
};

// After a restart, an open visit resumes in `Leaving`. Thus the gone time still applies,
// and a guest who is still in the zone continues the same visit.
export const resumeOpenVisit = (fields: OpenVisitFields): VisitState => ({
  _tag: "Leaving",
  ...fields,
});

export type VisitLogEvent = {
  readonly event:
    | "visit_opened"
    | "visit_first_alert"
    | "visit_reminder"
    | "visit_staff_came"
    | "visit_guest_left"
    | "visit_closed"
    | "visit_gap_started"
    | "visit_gap_ended";
  readonly reason: string;
};

const closeReason = (input: VisitInput, commands: ReadonlyArray<Command>): string => {
  if (input._tag === "Acknowledge") {
    return "coming";
  }
  if (input._tag === "Dismiss") {
    return "false_alarm";
  }
  return commands.some((c) => c._tag === "SendEventReply" && c.kind === "staff_came")
    ? "staff_came"
    : "gone";
};

// The visit events of one step, for the log (R9 of issue 118).
export const visitLogEvents = (
  before: VisitState,
  input: VisitInput,
  { state: after, commands }: StepResult,
): ReadonlyArray<VisitLogEvent> => {
  const events: Array<VisitLogEvent> = [];
  if (!isOpenVisit(before) && isOpenVisit(after)) {
    events.push({
      event: "visit_opened",
      reason: before._tag === "Cooldown" ? "guest_stayed_in_cooldown" : "wait_threshold",
    });
  }
  if (isOpenVisit(before) && !before.firstAlertSent && isOpenVisit(after) && after.firstAlertSent) {
    events.push({ event: "visit_first_alert", reason: "telegram_sent" });
  }
  if (before._tag === "Waiting" && after._tag === "Leaving") {
    events.push({ event: "visit_gap_started", reason: "no_guest" });
  }
  if (before._tag === "Leaving" && after._tag === "Waiting") {
    events.push({ event: "visit_gap_ended", reason: "guest_back" });
  }
  for (const command of commands) {
    if (command._tag === "SendReminder") {
      events.push({ event: "visit_reminder", reason: `reminder_${command.n}` });
    }
    if (command._tag === "SendEventReply") {
      events.push(
        command.kind === "staff_came"
          ? { event: "visit_staff_came", reason: "staff_zone" }
          : { event: "visit_guest_left", reason: "gone" },
      );
    }
    if (command._tag === "EndVisit") {
      events.push({ event: "visit_closed", reason: closeReason(input, commands) });
    }
  }
  return events;
};
