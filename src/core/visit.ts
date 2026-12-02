export type VisitSettings = {
  readonly waitMs: number;
  readonly emptyMs: number;
  readonly reminderMs: number;
  readonly maxReminders: number;
};

export type Occupancy = {
  readonly guest: boolean;
  readonly serving: boolean;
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
  | { readonly _tag: "Served"; readonly at: number };

export type PresentState = {
  readonly _tag: "Present";
  readonly guestSince: number;
  readonly waitingSince: number | undefined;
  readonly serving: boolean;
};

export type VisitState =
  | { readonly _tag: "Idle" }
  | PresentState
  | {
      readonly _tag: "Waiting";
      readonly visitId: string;
      readonly startedAt: number;
      readonly remindersSent: number;
      readonly acknowledged: boolean;
      readonly served: boolean;
    }
  | {
      readonly _tag: "Leaving";
      readonly visitId: string;
      readonly startedAt: number;
      readonly emptySince: number;
      readonly remindersSent: number;
      readonly acknowledged: boolean;
      readonly served: boolean;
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
      readonly kind: "coming" | "left" | "serving";
      readonly by?: string;
      readonly waitedSeconds?: number;
    };

export type StepResult = {
  readonly state: VisitState;
  readonly commands: ReadonlyArray<Command>;
};

type OpenVisit = Extract<VisitState, { readonly _tag: "Waiting" | "Leaving" }>;

const stay = (state: VisitState): StepResult => ({ state, commands: [] });

const visitIdFor = (startedAt: number): string => `visit-${startedAt}`;

const beginWaiting = (startedAt: number): VisitState => ({
  _tag: "Waiting",
  visitId: visitIdFor(startedAt),
  startedAt,
  remindersSent: 0,
  acknowledged: false,
  served: false,
});

const resumeWaiting = (state: OpenVisit): VisitState => ({
  _tag: "Waiting",
  visitId: state.visitId,
  startedAt: state.startedAt,
  remindersSent: state.remindersSent,
  acknowledged: state.acknowledged,
  served: state.served,
});

const presentAt = (
  guestSince: number,
  serving: boolean,
  waitingSince: number | undefined,
): PresentState => ({
  _tag: "Present",
  guestSince,
  waitingSince: serving ? undefined : waitingSince,
  serving,
});

const presentFromGuest = (at: number, serving: boolean): PresentState =>
  presentAt(at, serving, serving ? undefined : at);

const nextReminderAt = (settings: VisitSettings, state: OpenVisit): number | undefined => {
  if (state.acknowledged || state.served || state.remindersSent >= settings.maxReminders) {
    return undefined;
  }
  return state.startedAt + (state.remindersSent + 1) * settings.reminderMs;
};

const withReminder = (settings: VisitSettings, state: OpenVisit, now: number): StepResult => {
  const dueAt = nextReminderAt(settings, state);
  if (dueAt === undefined || now < dueAt) {
    return stay(state);
  }
  const n = state.remindersSent + 1;
  return {
    state: { ...state, remindersSent: n },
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
  present: PresentState,
  now: number,
): StepResult => {
  if (present.serving || present.waitingSince === undefined) {
    return stay(present);
  }
  if (now - present.waitingSince < settings.waitMs) {
    return stay(present);
  }
  const startedAt = present.waitingSince + settings.waitMs;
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

const guestWaitingAgain = (at: number): StepResult => ({
  state: presentFromGuest(at, false),
  commands: [],
});

const onGuest = (
  settings: VisitSettings,
  state: VisitState,
  serving: boolean,
  at: number,
): StepResult => {
  switch (state._tag) {
    case "Idle":
      return stay(presentFromGuest(at, serving));
    case "Present": {
      const waitingSince = serving ? undefined : (state.waitingSince ?? at);
      return maybeStartWaiting(settings, presentAt(state.guestSince, serving, waitingSince), at);
    }
    case "Waiting":
      if (state.served) {
        return serving ? stay(state) : guestWaitingAgain(at);
      }
      return withReminder(settings, state, at);
    case "Leaving":
      return stay(resumeWaiting(state));
  }
};

const onEmpty = (state: VisitState, at: number): StepResult => {
  switch (state._tag) {
    case "Idle":
    case "Present":
      return stay({ _tag: "Idle" });
    case "Waiting":
      return stay({
        _tag: "Leaving",
        visitId: state.visitId,
        startedAt: state.startedAt,
        emptySince: at,
        remindersSent: state.remindersSent,
        acknowledged: state.acknowledged,
        served: state.served,
      });
    case "Leaving":
      return stay(state);
  }
};

const onTick = (settings: VisitSettings, state: VisitState, now: number): StepResult => {
  switch (state._tag) {
    case "Idle":
      return stay(state);
    case "Present":
      return maybeStartWaiting(settings, state, now);
    case "Waiting":
      return withReminder(settings, state, now);
    case "Leaving": {
      if (now - state.emptySince < settings.emptyMs) {
        return withReminder(settings, state, now);
      }
      return {
        state: { _tag: "Idle" },
        commands: [{ _tag: "EditMessage", visitId: state.visitId, kind: "left" }],
      };
    }
  }
};

const onAcknowledge = (state: VisitState, visitId: string, by: string): StepResult => {
  if (state._tag !== "Waiting" && state._tag !== "Leaving") {
    return stay(state);
  }
  if (state.visitId !== visitId || state.acknowledged) {
    return stay(state);
  }
  return {
    state: { ...state, acknowledged: true },
    commands: [{ _tag: "EditMessage", visitId: state.visitId, kind: "coming", by }],
  };
};

const onServed = (state: VisitState, at: number): StepResult => {
  if (state._tag !== "Waiting" && state._tag !== "Leaving") {
    return stay(state);
  }
  if (state.served) {
    return stay(state);
  }
  const waitedSeconds = at - state.startedAt;
  return {
    state: { ...state, served: true },
    commands: [
      {
        _tag: "EditMessage",
        visitId: state.visitId,
        kind: "serving",
        waitedSeconds,
      },
    ],
  };
};

export const step = (settings: VisitSettings, state: VisitState, input: VisitInput): StepResult => {
  switch (input._tag) {
    case "Occupancy":
      return input.guest
        ? onGuest(settings, state, input.serving, input.at)
        : onEmpty(state, input.at);
    case "Tick":
      return onTick(settings, state, input.now);
    case "Acknowledge":
      return onAcknowledge(state, input.visitId, input.by);
    case "Served":
      return onServed(state, input.at);
  }
};

export const nextWakeUp = (settings: VisitSettings, state: VisitState): number | undefined => {
  switch (state._tag) {
    case "Idle":
      return undefined;
    case "Present":
      if (state.serving || state.waitingSince === undefined) {
        return undefined;
      }
      return state.waitingSince + settings.waitMs;
    case "Waiting":
      return nextReminderAt(settings, state);
    case "Leaving": {
      const endAt = state.emptySince + settings.emptyMs;
      const reminderAt = nextReminderAt(settings, state);
      return reminderAt === undefined ? endAt : Math.min(endAt, reminderAt);
    }
  }
};
