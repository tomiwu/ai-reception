import { Context, Effect, Layer, Option, Ref } from "effect";
import type { Frame } from "../frames/FrameSource.ts";
import type { GatedZoneLabel } from "../label/GatedLabeler.ts";

// At most this number of frames for each alert. They are the last frames before the alert.
const MAX_FRAMES = 10;
// Feedback can come some minutes after the alert. Keep the frames of the last alerts.
const MAX_ALERTS = 50;

type State = {
  readonly recent: ReadonlyArray<number>;
  readonly byAlert: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly alertPhoto: Option.Option<Frame>;
};

// A photo for the first alert: a fresh guest-present label and no person in the staff zone.
// Without a staff zone, the labels have no staff label.
export const qualifiesAlertPhoto = (
  labels: ReadonlyArray<GatedZoneLabel>,
  minConfidence: number,
): boolean => {
  const guest = labels.find((item) => item.zone === "guest");
  const staff = labels.find((item) => item.zone === "staff");
  return (
    guest !== undefined &&
    !guest.reused &&
    guest.confidence >= minConfidence &&
    guest.persons >= 1 &&
    (staff === undefined || staff.persons < 1)
  );
};

// The alert frames: the frames from the wait start to the alert.
export class AlertFrames extends Context.Service<
  AlertFrames,
  {
    // Call for each frame, before the frame can start an alert.
    readonly noteFrame: (frameAt: number) => Effect.Effect<void>;
    readonly noteAlertPhotoCandidate: (frame: Frame) => Effect.Effect<void>;
    // The last photo candidate at or after `sinceAt`. An older candidate is from an earlier visit.
    readonly alertPhotoSince: (sinceAt: number) => Effect.Effect<Option.Option<Frame>>;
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
    const state = yield* Ref.make<State>({
      recent: [],
      byAlert: new Map(),
      alertPhoto: Option.none(),
    });
    return {
      noteFrame: (frameAt) =>
        Ref.update(state, (current) => ({
          ...current,
          recent: [...current.recent, frameAt].slice(-MAX_FRAMES),
        })),
      noteAlertPhotoCandidate: (frame) =>
        Ref.update(state, (current) => ({ ...current, alertPhoto: Option.some(frame) })),
      alertPhotoSince: (sinceAt) =>
        Effect.map(Ref.get(state), ({ alertPhoto }) =>
          Option.filter(alertPhoto, (frame) => frame.at >= sinceAt),
        ),
      markAlert: (alertId, waitSinceAt, alertAt) =>
        Ref.update(state, (current) => {
          const ids = current.recent
            .filter((at) => at >= waitSinceAt && at <= alertAt)
            .map((at) => String(at));
          const kept = [...current.byAlert]
            .filter(([id]) => id !== alertId)
            .slice(-(MAX_ALERTS - 1));
          return { ...current, byAlert: new Map([...kept, [alertId, ids]]) };
        }),
      frameIds: (alertId) =>
        Effect.map(Ref.get(state), ({ byAlert }) => byAlert.get(alertId) ?? []),
    };
  }),
);
