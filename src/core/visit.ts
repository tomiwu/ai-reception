export type VisitSettings = {
  readonly waitMs: number;
  readonly emptyMs: number;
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
  | { readonly _tag: "CameraOk"; readonly at: number };

export type VisitState =
  | { readonly _tag: "Idle" }
  // `waitingSince` is undefined while staff serves the guest.
  | { readonly _tag: "Present"; readonly waitingSince: number | undefined }
  | {
      readonly _tag: "Waiting";
      readonly visitId: string;
      readonly startedAt: number;
      readonly remindersSent: number;
      readonly acknowledged: boolean;
      readonly served: boolean;
      readonly cameraStale: boolean;
      readonly reminderNotBefore: number | undefined;
    }
  | {
      readonly _tag: "Leaving";
      readonly visitId: string;
      readonly startedAt: number;
      readonly emptySince: number;
      readonly remindersSent: number;
      readonly acknowledged: boolean;
      readonly served: boolean;
      readonly cameraStale: boolean;
      readonly reminderNotBefore: number | undefined;
    };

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

const stay = (state: VisitState): StepResult => ({ state, commands: [] });

const visitIdFor = (startedAt: number): string => `visit-${startedAt}`;

const present = (waitingSince: number | undefined): VisitState => ({
  _tag: "Present",
  waitingSince,
});

const beginWaiting = (startedAt: number): VisitState => ({
  _tag: "Waiting",
  visitId: visitIdFor(startedAt),
  startedAt,
  remindersSent: 0,
  acknowledged: false,
  served: false,
  cameraStale: false,
  reminderNotBefore: undefined,
});

const resumeWaiting = (state: OpenVisit): WaitingVisit => ({
  _tag: "Waiting",
  visitId: state.visitId,
  startedAt: state.startedAt,
  remindersSent: state.remindersSent,
  acknowledged: state.acknowledged,
  served: state.served,
  cameraStale: state.cameraStale,
  reminderNotBefore: state.reminderNotBefore,
});

export const acceptsReminder = (state: VisitState, visitId: string): boolean =>
  state._tag === "Waiting" &&
  state.visitId === visitId &&
  !state.acknowledged &&
  !state.served &&
  !state.cameraStale;

const nextReminderAt = (settings: VisitSettings, state: WaitingVisit): number | undefined => {
  if (!acceptsReminder(state, state.visitId) || state.remindersSent >= settings.maxReminders) {
    return undefined;
  }
  if (state.reminderNotBefore !== undefined) {
    return state.reminderNotBefore;
  }
  return state.startedAt + (state.remindersSent + 1) * settings.reminderMs;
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
    state: beginWaiting(startedAt),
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

const onServed = (state: OpenVisit, at: number): StepResult => {
  if (state.served) {
    return stay(state);
  }
  return {
    state: { ...state, served: true },
    commands: [
      {
        _tag: "SendEventReply",
        visitId: state.visitId,
        kind: "staff_came",
        atMillis: at,
        waitedSeconds: waitedSecondsAt(state.startedAt, at),
      },
    ],
  };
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
    case "Present":
      return maybeStartWaiting(settings, staff ? undefined : (state.waitingSince ?? at), at);
    case "Waiting":
    case "Leaving":
      if (staff) {
        return onServed(resumeWaiting(state), at);
      }
      // Staff has left and the guest waits again. This starts a new visit.
      if (state.served) {
        return stay(present(at));
      }
      return state._tag === "Waiting"
        ? withReminder(settings, state, at)
        : stay(resumeWaiting(state));
  }
};

const onEmpty = (state: VisitState, at: number): StepResult => {
  switch (state._tag) {
    case "Idle":
    case "Present":
      return stay({ _tag: "Idle" });
    case "Waiting":
      return stay({ ...state, _tag: "Leaving", emptySince: at });
    case "Leaving":
      return stay(state);
  }
};

const onTick = (settings: VisitSettings, state: VisitState, now: number): StepResult => {
  switch (state._tag) {
    case "Idle":
      return stay(state);
    case "Present":
      return maybeStartWaiting(settings, state.waitingSince, now);
    case "Waiting":
      return withReminder(settings, state, now);
    case "Leaving": {
      if (now - state.emptySince < settings.emptyMs) {
        return stay(state);
      }
      const end: Command = { _tag: "EndVisit", visitId: state.visitId };
      // After "staff came", no "guest left" message.
      if (state.served) {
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
  const scheduled = state.startedAt + (state.remindersSent + 1) * settings.reminderMs;
  const reminderNotBefore = at >= scheduled ? at + settings.reminderMs : undefined;
  return stay({
    ...state,
    cameraStale: false,
    reminderNotBefore,
  });
};

const stopReminders = (state: VisitState, visitId: string): OpenVisit | undefined => {
  if (state._tag !== "Waiting" && state._tag !== "Leaving") {
    return undefined;
  }
  if (state.visitId !== visitId || state.acknowledged) {
    return undefined;
  }
  const next: OpenVisit = { ...state, acknowledged: true };
  return next;
};

const endOpenVisit = (state: OpenVisit, commands: ReadonlyArray<Command>): StepResult => ({
  state: { _tag: "Idle" },
  commands: [...commands, { _tag: "EndVisit", visitId: state.visitId }],
});

const onAcknowledge = (state: VisitState, visitId: string, by: string): StepResult => {
  const next = stopReminders(state, visitId);
  if (next === undefined) {
    return stay(state);
  }
  return endOpenVisit(next, [{ _tag: "EditMessage", visitId, kind: "coming", by }]);
};

const onDismiss = (
  state: VisitState,
  input: Extract<VisitInput, { readonly _tag: "Dismiss" }>,
): StepResult => {
  const next = stopReminders(state, input.visitId);
  if (next === undefined) {
    return stay(state);
  }
  if (input.reason === "false_alarm") {
    return endOpenVisit(next, [
      { _tag: "EditMessage", visitId: input.visitId, kind: "false_alarm" },
    ]);
  }
  return { state: next, commands: [] };
};

export const step = (settings: VisitSettings, state: VisitState, input: VisitInput): StepResult => {
  switch (input._tag) {
    case "Occupancy":
      return input.guest
        ? onGuest(settings, state, input.staff, input.at)
        : onEmpty(state, input.at);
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
  }
};

export const nextWakeUp = (settings: VisitSettings, state: VisitState): number | undefined => {
  switch (state._tag) {
    case "Idle":
      return undefined;
    case "Present":
      return state.waitingSince === undefined ? undefined : state.waitingSince + settings.waitMs;
    case "Waiting":
      return nextReminderAt(settings, state);
    case "Leaving":
      return state.emptySince + settings.emptyMs;
  }
};
