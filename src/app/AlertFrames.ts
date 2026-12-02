import { Context, Effect, Layer, Ref } from "effect";

// At most this number of frames for each alert. They are the last frames before the alert.
const MAX_FRAMES = 10;
// Feedback can come some minutes after the alert. Keep the frames of the last alerts.
const MAX_ALERTS = 50;

type State = {
  readonly recent: ReadonlyArray<number>;
  readonly byAlert: ReadonlyMap<string, ReadonlyArray<string>>;
};

// The alert frames: the frames from the wait start to the alert.
export class AlertFrames extends Context.Service<
  AlertFrames,
  {
    // Call for each frame, before the frame can start an alert.
    readonly noteFrame: (frameAt: number) => Effect.Effect<void>;
    readonly markAlert: (
      alertId: string,
      waitSinceAt: number,
      alertAt: number,
    ) => Effect.Effect<void>;
    readonly frameIds: (alertId: string) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("AlertFrames") {}

export const AlertFramesLive: Layer.Layer<AlertFrames> = Layer.effect(
  AlertFrames,
  Effect.gen(function* () {
    const state = yield* Ref.make<State>({ recent: [], byAlert: new Map() });
    return {
      noteFrame: (frameAt) =>
        Ref.update(state, (current) => ({
          ...current,
          recent: [...current.recent, frameAt].slice(-MAX_FRAMES),
        })),
      markAlert: (alertId, waitSinceAt, alertAt) =>
        Ref.update(state, ({ recent, byAlert }) => {
          const ids = recent
            .filter((at) => at >= waitSinceAt && at <= alertAt)
            .map((at) => String(at));
          const kept = [...byAlert].filter(([id]) => id !== alertId).slice(-(MAX_ALERTS - 1));
          return { recent, byAlert: new Map([...kept, [alertId, ids]]) };
        }),
      frameIds: (alertId) =>
        Effect.map(Ref.get(state), ({ byAlert }) => byAlert.get(alertId) ?? []),
    };
  }),
);
