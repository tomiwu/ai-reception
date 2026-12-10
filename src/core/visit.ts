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

type OpenVisitFields = {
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

export type VisitLogEvent =
  | "visit_opened"
  | "visit_first_alert"
  | "visit_reminder"
  | "visit_staff_came"
  | "visit_guest_left"
  | "visit_closed"
  | "visit_gap_started"
  | "visit_gap_ended"
  | "visit_restored";

type OpenVisit = Extract<VisitState, { readonly _tag: "Waiting" | "Leaving" }>;
type WaitingVisit = Extract<VisitState, { readonly _tag: "Waiting" }>;

const stay = (state: VisitState): StepResult => ({ state, commands: [] });

const visitIdFor = (startedAt: number): string => `visit-${startedAt}`;

const present = (waitingSince: number | undefined): VisitState => ({
  _tag: "Present",
  waitingSince,
});

const openVisitFields = (startedAt: number, at: number): OpenVisitFields => ({
  visitId: visitIdFor(startedAt),
  startedAt,
  lastGuestSeenAt: at,
  remindersSent: 0,
  acknowledged: false,
  firstAlertSent: false,
  firstAlertAt: undefined,
  cameraStale: false,
  reminderNotBefore: undefined,
});

const beginWaiting = (startedAt: number, at: number): WaitingVisit => ({
  _tag: "Waiting",
  ...openVisitFields(startedAt, at),
});

const resumeWaiting = (state: OpenVisit, at: number): WaitingVisit => ({
  _tag: "Waiting",
  visitId: state.visitId,
  startedAt: state.startedAt,
  lastGuestSeenAt: at,
  remindersSent: state.remindersSent,
  acknowledged: state.acknowledged,
  firstAlertSent: state.firstAlertSent,
  firstAlertAt: state.firstAlertAt,
  cameraStale: state.cameraStale,
  reminderNotBefore: state.reminderNotBefore,
});

export const acceptsReminder = (state: VisitState, visitId: string): boolean =>
  state._tag === "Waiting" &&
  state.visitId === visitId &&
  state.firstAlertSent &&
  !state.acknowledged &&
  !state.cameraStale;

const alertAnchor = (state: WaitingVisit): number => state.firstAlertAt ?? state.startedAt;

const nextReminderAt = (settings: VisitSettings, state: WaitingVisit): number | undefined => {
  if (!state.firstAlertSent || state.acknowledged || state.cameraStale) {
    return undefined;
  }
  if (state.remindersSent >= settings.maxReminders) {
    return undefined;
  }
  if (state.reminderNotBefore !== undefined) {
    return state.reminderNotBefore;
  }
  return alertAnchor(state) + (state.remindersSent + 1) * settings.reminderMs;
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

const gapEndedReminderNotBefore = (
  settings: VisitSettings,
  state: WaitingVisit,
  at: number,
): number | undefined => {
  const scheduled = alertAnchor(state) + (state.remindersSent + 1) * settings.reminderMs;
  return at >= scheduled ? at + settings.reminderMs : state.reminderNotBefore;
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
  return {
    state: beginWaiting(startedAt, now),
    commands: [
      {
        _tag: "SendWaitMessage",
        visitId: visitIdFor(startedAt),
        startedAt,
      },
    ],
  };
};

const waitedSecondsAt = (startedAt: number, at: number): number =>
  Math.max(0, Math.floor((at - startedAt) / 1_000));

const staffClose = (state: OpenVisit, at: number): StepResult => ({
  state: { _tag: "AwaitingStaffLeave" },
  commands: [
    {
      _tag: "SendEventReply",
      visitId: state.visitId,
      kind: "staff_came",
      atMillis: at,
      waitedSeconds: waitedSecondsAt(state.startedAt, at),
    },
    { _tag: "EndVisit", visitId: state.visitId },
  ],
});

const closeGone = (state: OpenVisit, now: number): StepResult => {
  const end: Command = { _tag: "EndVisit", visitId: state.visitId };
  if (!state.firstAlertSent) {
    return { state: { _tag: "Idle" }, commands: [end] };
  }
  return {
    state: { _tag: "Idle" },
    commands: [
      {
        _tag: "SendEventReply",
        visitId: state.visitId,
        kind: "guest_left",
        atMillis: now,
        waitedSeconds: waitedSecondsAt(state.startedAt, now),
      },
      end,
    ],
  };
};

const cooldownFrom = (settings: VisitSettings, at: number): VisitState => ({
  _tag: "Cooldown",
  until: at + settings.reopenCooldownMs,
  guestSince: undefined,
});

const cooldownGuestStep = (
  settings: VisitSettings,
  state: Extract<VisitState, { readonly _tag: "Cooldown" }>,
  at: number,
): StepResult => {
  const guestSince = state.guestSince ?? at;
  const next = { ...state, guestSince };
  if (at - guestSince >= settings.visitGoneMs) {
    return maybeStartWaiting(settings, at - settings.waitMs, at);
  }
  return stay(next);
};

const onGuest = (
  settings: VisitSettings,
  state: VisitState,
  staff: boolean,
  at: number,
): StepResult => {
  switch (state._tag) {
    case "Idle":
      return stay(present(staff ? undefined : at));
    case "AwaitingStaffLeave":
      if (staff) {
        return stay(state);
      }
      return stay({
        _tag: "Cooldown",
        until: at + settings.reopenCooldownMs,
        guestSince: at,
      });
    case "Cooldown":
      if (staff) {
        return stay({ ...state, guestSince: undefined });
      }
      return cooldownGuestStep(settings, state, at);
    case "Present":
      return maybeStartWaiting(settings, staff ? undefined : (state.waitingSince ?? at), at);
    case "Waiting":
    case "Leaving":
      if (staff) {
        return staffClose(state, at);
      }
      if (state._tag === "Leaving") {
        const waiting = resumeWaiting(state, at);
        return {
          state: {
            ...waiting,
            reminderNotBefore: gapEndedReminderNotBefore(settings, waiting, at),
          },
          commands: [],
        };
      }
      return withReminder(settings, { ...state, lastGuestSeenAt: at }, at);
  }
};

const onEmpty = (settings: VisitSettings, state: VisitState, at: number): StepResult => {
  switch (state._tag) {
    case "Idle":
    case "Present":
      return stay({ _tag: "Idle" });
    case "AwaitingStaffLeave":
      return stay(cooldownFrom(settings, at));
    case "Cooldown":
      return stay({ ...state, guestSince: undefined });
    case "Waiting":
      return stay({ ...state, _tag: "Leaving" });
    case "Leaving":
      return stay(state);
  }
};

const onTick = (settings: VisitSettings, state: VisitState, now: number): StepResult => {
  switch (state._tag) {
    case "Idle":
    case "AwaitingStaffLeave":
      return stay(state);
    case "Cooldown":
      if (now < state.until) {
        return stay(state);
      }
      if (state.guestSince !== undefined) {
        return maybeStartWaiting(settings, state.guestSince, now);
      }
      return stay({ _tag: "Idle" });
    case "Present":
      return maybeStartWaiting(settings, state.waitingSince, now);
    case "Waiting":
      return withReminder(settings, state, now);
    case "Leaving": {
      if (now - state.lastGuestSeenAt < settings.visitGoneMs) {
        return stay(state);
      }
      return closeGone(state, now);
    }
  }
};

const onCameraStale = (state: VisitState): StepResult => {
  if ((state._tag !== "Waiting" && state._tag !== "Leaving") || state.cameraStale) {
    return stay(state);
  }
  return {
    state: { ...state, cameraStale: true },
    commands: [{ _tag: "EditMessage", visitId: state.visitId, kind: "camera_unavailable" }],
  };
};

const onCameraOk = (settings: VisitSettings, state: VisitState, at: number): StepResult => {
  if ((state._tag !== "Waiting" && state._tag !== "Leaving") || !state.cameraStale) {
    return stay(state);
  }
  if (state._tag === "Leaving") {
    return stay({ ...state, cameraStale: false });
  }
  const scheduled = alertAnchor(state) + (state.remindersSent + 1) * settings.reminderMs;
  const reminderNotBefore = at >= scheduled ? at + settings.reminderMs : undefined;
  return stay({
    ...state,
    cameraStale: false,
    reminderNotBefore,
  });
};

const onFirstAlertSent = (state: VisitState, at: number): StepResult => {
  if (state._tag !== "Waiting" && state._tag !== "Leaving") {
    return stay(state);
  }
  if (state.firstAlertSent) {
    return stay(state);
  }
  const waiting: WaitingVisit =
    state._tag === "Waiting"
      ? { ...state, firstAlertSent: true, firstAlertAt: at }
      : resumeWaiting({ ...state, firstAlertSent: true, firstAlertAt: at }, at);
  return { state: waiting, commands: [] };
};

// The open visit that a button press can answer: the same visit, not answered before.
const answerable = (state: VisitState, visitId: string): state is OpenVisit =>
  (state._tag === "Waiting" || state._tag === "Leaving") &&
  state.visitId === visitId &&
  !state.acknowledged;

// After "I am coming" or "False alarm": edit the alert and close the visit.
// Thus the visit gets no "staff came" or "guest left" message.
const editAndEnd = (edit: Extract<Command, { readonly _tag: "EditMessage" }>): StepResult => ({
  state: { _tag: "Idle" },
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
      return input.guest
        ? onGuest(settings, state, input.staff, input.at)
        : onEmpty(settings, state, input.at);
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
      return state.until;
    case "Present":
      return state.waitingSince === undefined ? undefined : state.waitingSince + settings.waitMs;
    case "Waiting":
      return nextReminderAt(settings, state);
    case "Leaving":
      return state.lastGuestSeenAt + settings.visitGoneMs;
  }
};

export const isOpenVisit = (state: VisitState): state is OpenVisit =>
  state._tag === "Waiting" || state._tag === "Leaving";

// After a restart, an open visit resumes in `Leaving` so the gone timer still applies.
export const resumeOpenVisit = (fields: OpenVisitFields): VisitState => ({
  _tag: "Leaving",
  ...fields,
});
