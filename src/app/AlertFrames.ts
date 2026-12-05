import { Context, Effect, Layer, Option, Ref } from "effect";
import { isConfident, type OccupancySettings } from "../core/occupancy.ts";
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

const staffZoneEmpty = (labels: ReadonlyArray<GatedZoneLabel>, hasStaffZone: boolean): boolean => {
  if (!hasStaffZone) {
    return true;
  }
  const staff = labels.find((item) => item.zone === "staff");
  return staff === undefined || staff.persons < 1;
};

export const qualifiesAlertPhoto = (
  labels: ReadonlyArray<GatedZoneLabel>,
  settings: OccupancySettings,
  hasStaffZone: boolean,
): boolean => {
  const guest = labels.find((item) => item.zone === "guest");
  return (
    guest !== undefined &&
    guest.reused === false &&
    isConfident(guest, settings) &&
    guest.persons >= 1 &&
    staffZoneEmpty(labels, hasStaffZone)
  );
};

// The alert frames: the frames from the wait start to the alert.
export class AlertFrames extends Context.Service<
  AlertFrames,
  {
    // Call for each frame, before the frame can start an alert.
    readonly noteFrame: (frameAt: number) => Effect.Effect<void>;
    readonly noteAlertPhotoCandidate: (frame: Frame) => Effect.Effect<void>;
    readonly takeAlertPhoto: () => Effect.Effect<Option.Option<Frame>>;
    readonly clearAlertPhoto: () => Effect.Effect<void>;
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
      takeAlertPhoto: () => Effect.map(Ref.get(state), (current) => current.alertPhoto),
      clearAlertPhoto: () =>
        Ref.update(state, (current) => ({ ...current, alertPhoto: Option.none() })),
      markAlert: (alertId, waitSinceAt, alertAt) =>
        Ref.update(state, ({ recent, byAlert, alertPhoto }) => {
          const ids = recent
            .filter((at) => at >= waitSinceAt && at <= alertAt)
            .map((at) => String(at));
          const kept = [...byAlert].filter(([id]) => id !== alertId).slice(-(MAX_ALERTS - 1));
          return { recent, alertPhoto, byAlert: new Map([...kept, [alertId, ids]]) };
        }),
      frameIds: (alertId) =>
        Effect.map(Ref.get(state), ({ byAlert }) => byAlert.get(alertId) ?? []),
    };
  }),
);
