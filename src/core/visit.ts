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

const visitId = (startedAt: number): string => `visit-${startedAt}`;

const beginWaiting = (startedAt: number): VisitState => ({
  _tag: "Waiting",
  visitId: visitId(startedAt),
  startedAt,
  remindersSent: 0,
  acknowledged: false,
});

const reminderCommands = (
  settings: VisitSettings,
  state: Extract<VisitState, { _tag: "Waiting" | "Leaving" }>,
  now: number,
): { state: VisitState; commands: Command[] } => {
  if (state.acknowledged || state.remindersSent >= settings.maxReminders) {
    return { state, commands: [] };
  }
  const nextAt = state.startedAt + (state.remindersSent + 1) * settings.reminderSeconds;
  if (now < nextAt) {
    return { state, commands: [] };
  }
  const n = state.remindersSent + 1;
  const waitedSeconds = now - state.startedAt;
  const command: Command = {
    _tag: "SendReminder",
    visitId: state.visitId,
    n,
    waitedSeconds,
  };
  const nextState =
    state._tag === "Waiting" ? { ...state, remindersSent: n } : { ...state, remindersSent: n };
  return { state: nextState, commands: [command] };
};

const maybeStartWaiting = (
  settings: VisitSettings,
  occupiedSince: number,
  now: number,
): StepResult => {
  if (now - occupiedSince < settings.waitSeconds) {
    return {
      state: { _tag: "Present", occupiedSince },
      commands: [],
    };
  }
  const startedAt = occupiedSince + settings.waitSeconds;
  return {
    state: beginWaiting(startedAt),
    commands: [
      {
        _tag: "SendWaitMessage",
        visitId: visitId(startedAt),
        startedAt,
      },
    ],
  };
};

export const step = (settings: VisitSettings, state: VisitState, input: VisitInput): StepResult => {
  switch (input._tag) {
    case "Occupancy": {
      if (input.guest) {
        switch (state._tag) {
          case "Idle":
            return {
              state: { _tag: "Present", occupiedSince: input.at },
              commands: [],
            };
          case "Present":
            return maybeStartWaiting(settings, state.occupiedSince, input.at);
          case "Waiting": {
            const reminded = reminderCommands(settings, state, input.at);
            return { state: reminded.state, commands: reminded.commands };
          }
          case "Leaving":
            return {
              state: {
                _tag: "Waiting",
                visitId: state.visitId,
                startedAt: state.startedAt,
                remindersSent: state.remindersSent,
                acknowledged: state.acknowledged,
              },
              commands: [],
            };
        }
      }
      switch (state._tag) {
        case "Idle":
        case "Present":
          return { state: { _tag: "Idle" }, commands: [] };
        case "Waiting":
          return {
            state: {
              _tag: "Leaving",
              visitId: state.visitId,
              startedAt: state.startedAt,
              emptySince: input.at,
              remindersSent: state.remindersSent,
              acknowledged: state.acknowledged,
            },
            commands: [],
          };
        case "Leaving":
          return { state, commands: [] };
      }
      return { state, commands: [] };
    }
    case "Tick": {
      switch (state._tag) {
        case "Idle":
          return { state, commands: [] };
        case "Present":
          return maybeStartWaiting(settings, state.occupiedSince, input.now);
        case "Waiting": {
          const reminded = reminderCommands(settings, state, input.now);
          return { state: reminded.state, commands: reminded.commands };
        }
        case "Leaving": {
          if (input.now - state.emptySince < settings.emptySeconds) {
            const reminded = reminderCommands(settings, state, input.now);
            return { state: reminded.state, commands: reminded.commands };
          }
          return {
            state: { _tag: "Idle" },
            commands: [
              {
                _tag: "EditMessage",
                visitId: state.visitId,
                kind: "left",
              },
            ],
          };
        }
      }
      return { state, commands: [] };
    }
    case "Acknowledge": {
      if (state._tag !== "Waiting" && state._tag !== "Leaving") {
        return { state, commands: [] };
      }
      if (state.visitId !== input.visitId) {
        return { state, commands: [] };
      }
      if (state.acknowledged) {
        return { state, commands: [] };
      }
      const nextState = { ...state, acknowledged: true };
      return {
        state: nextState,
        commands: [
          {
            _tag: "EditMessage",
            visitId: state.visitId,
            kind: "coming",
            by: input.by,
          },
        ],
      };
    }
  }
};

export const nextWakeUp = (settings: VisitSettings, state: VisitState): number | undefined => {
  switch (state._tag) {
    case "Idle":
      return undefined;
    case "Present":
      return state.occupiedSince + settings.waitSeconds;
    case "Waiting": {
      if (state.acknowledged || state.remindersSent >= settings.maxReminders) {
        return undefined;
      }
      return state.startedAt + (state.remindersSent + 1) * settings.reminderSeconds;
    }
    case "Leaving": {
      const endAt = state.emptySince + settings.emptySeconds;
      if (state.acknowledged || state.remindersSent >= settings.maxReminders) {
        return endAt;
      }
      const reminderAt = state.startedAt + (state.remindersSent + 1) * settings.reminderSeconds;
      return Math.min(endAt, reminderAt);
    }
  }
};
