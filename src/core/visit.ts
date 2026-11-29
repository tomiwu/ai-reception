export type VisitSettings = {
  readonly waitSeconds: number;
  readonly emptySeconds: number;
  readonly reminderSeconds: number;
  readonly maxReminders: number;
};

export type Occupancy = {
  readonly guest: boolean;
  readonly at: number;
};

export type VisitInput =
  | (Occupancy & { readonly _tag: "Occupancy" })
  | { readonly _tag: "Tick"; readonly now: number }
  | {
      readonly _tag: "Acknowledge";
      readonly visitId: string;
      readonly by: string;
    };

export type VisitState =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Present"; readonly occupiedSince: number }
  | {
      readonly _tag: "Waiting";
      readonly visitId: string;
      readonly startedAt: number;
      readonly remindersSent: number;
      readonly acknowledged: boolean;
    }
  | {
      readonly _tag: "Leaving";
      readonly visitId: string;
      readonly startedAt: number;
      readonly emptySince: number;
      readonly remindersSent: number;
      readonly acknowledged: boolean;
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
      readonly kind: "coming" | "left";
      readonly by?: string;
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
});

const resumeWaiting = (state: OpenVisit): VisitState => ({
  _tag: "Waiting",
  visitId: state.visitId,
  startedAt: state.startedAt,
  remindersSent: state.remindersSent,
  acknowledged: state.acknowledged,
});

const nextReminderAt = (settings: VisitSettings, state: OpenVisit): number | undefined => {
  if (state.acknowledged || state.remindersSent >= settings.maxReminders) {
    return undefined;
  }
  return state.startedAt + (state.remindersSent + 1) * settings.reminderSeconds;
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
  occupiedSince: number,
  now: number,
): StepResult => {
  if (now - occupiedSince < settings.waitSeconds) {
    return stay({ _tag: "Present", occupiedSince });
  }
  const startedAt = occupiedSince + settings.waitSeconds;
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

const onGuest = (settings: VisitSettings, state: VisitState, at: number): StepResult => {
  switch (state._tag) {
    case "Idle":
      return stay({ _tag: "Present", occupiedSince: at });
    case "Present":
      return maybeStartWaiting(settings, state.occupiedSince, at);
    case "Waiting":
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
      return maybeStartWaiting(settings, state.occupiedSince, now);
    case "Waiting":
      return withReminder(settings, state, now);
    case "Leaving": {
      if (now - state.emptySince < settings.emptySeconds) {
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

export const step = (settings: VisitSettings, state: VisitState, input: VisitInput): StepResult => {
  switch (input._tag) {
    case "Occupancy":
      return input.guest ? onGuest(settings, state, input.at) : onEmpty(state, input.at);
    case "Tick":
      return onTick(settings, state, input.now);
    case "Acknowledge":
      return onAcknowledge(state, input.visitId, input.by);
  }
};

export const nextWakeUp = (settings: VisitSettings, state: VisitState): number | undefined => {
  switch (state._tag) {
    case "Idle":
      return undefined;
    case "Present":
      return state.occupiedSince + settings.waitSeconds;
    case "Waiting":
      return nextReminderAt(settings, state);
    case "Leaving": {
      const endAt = state.emptySince + settings.emptySeconds;
      const reminderAt = nextReminderAt(settings, state);
      return reminderAt === undefined ? endAt : Math.min(endAt, reminderAt);
    }
  }
};
