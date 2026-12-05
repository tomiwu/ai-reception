import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect";
import {
  emptyZoneTrack,
  isConfident,
  type OccupancyChange,
  type OccupancySettings,
  observe,
  type ZoneTrack,
} from "../core/occupancy.ts";
import { type ReceptionState, receptionStateOf } from "../core/receptionState.ts";
import type { Zone } from "../core/zones.ts";
import type { ZoneLabel } from "../label/Labeler.ts";

export type ObservedZoneLabel = ZoneLabel & { readonly reused?: boolean };

const RING_SIZE = 50;

export type ZoneChangeEvent = {
  readonly at: number;
  readonly zone: Zone;
  readonly change: OccupancyChange;
  readonly state: ReceptionState;
};

export type ZoneOccupancySnapshot = {
  readonly guest: boolean;
  readonly staff: boolean;
  readonly at: number;
};

export type ReceptionSnapshot = {
  readonly state: ReceptionState;
  readonly guest: boolean;
  readonly staff: boolean;
  readonly guestWaitStart: number | undefined;
  readonly lastLabels: ReadonlyArray<ZoneLabel>;
  readonly recentChanges: ReadonlyArray<ZoneChangeEvent>;
};

export type ReceptionStateServiceOptions = {
  readonly occupancy: OccupancySettings;
  readonly hasStaffZone: boolean;
};

export interface ReceptionStateServiceApi {
  readonly current: Effect.Effect<ReceptionSnapshot>;
  readonly changes: Stream.Stream<ZoneChangeEvent>;
  readonly occupancy: Stream.Stream<ZoneOccupancySnapshot>;
  readonly observe: (labels: ReadonlyArray<ObservedZoneLabel>) => Effect.Effect<void>;
}

export class ReceptionStateService extends Context.Service<
  ReceptionStateService,
  ReceptionStateServiceApi
>()("ReceptionStateService") {}

type Tracks = Readonly<Record<Zone, ZoneTrack>>;

type Model = {
  readonly tracks: Tracks;
  readonly guestWaitStart: number | undefined;
  readonly lastLabels: ReadonlyArray<ZoneLabel>;
  readonly recentChanges: ReadonlyArray<ZoneChangeEvent>;
};

type StepResult = {
  readonly events: ReadonlyArray<ZoneChangeEvent>;
  readonly occupancy: ZoneOccupancySnapshot | undefined;
};

const ZONES: ReadonlyArray<Zone> = ["guest", "staff"];

const stateOf = (tracks: Tracks): ReceptionState =>
  receptionStateOf({ guest: tracks.guest.occupied, staff: tracks.staff.occupied });

const snapshotOf = (model: Model): ReceptionSnapshot => ({
  state: stateOf(model.tracks),
  guest: model.tracks.guest.occupied,
  staff: model.tracks.staff.occupied,
  guestWaitStart: model.guestWaitStart,
  lastLabels: model.lastLabels,
  recentChanges: model.recentChanges,
});

// Labels for a zone that is not in `zones` change nothing.
const step = (
  model: Model,
  labels: ReadonlyArray<ObservedZoneLabel>,
  zones: ReadonlyArray<Zone>,
  settings: OccupancySettings,
): readonly [StepResult, Model] => {
  const at = labels.reduce((max, item) => Math.max(max, item.at), 0);
  const trackOf = (zone: Zone): ZoneTrack => {
    const before = model.tracks[zone];
    const label = labels.find((item) => item.zone === zone);
    return label !== undefined && zones.includes(zone) && label.reused !== true
      ? observe(before, label, settings)
      : before;
  };
  const tracks: Tracks = { guest: trackOf("guest"), staff: trackOf("staff") };
  const state = stateOf(tracks);
  const events = ZONES.filter((zone) => tracks[zone].occupied !== model.tracks[zone].occupied).map(
    (zone): ZoneChangeEvent => ({
      at,
      zone,
      change: tracks[zone].occupied ? "occupied" : "empty",
      state,
    }),
  );
  const waiting = tracks.guest.occupied && !tracks.staff.occupied;
  const next: Model = {
    tracks,
    guestWaitStart: waiting ? (model.guestWaitStart ?? at) : undefined,
    lastLabels: labels,
    recentChanges: [...model.recentChanges, ...events].slice(-RING_SIZE),
  };
  const occupancy =
    events.length > 0
      ? { guest: tracks.guest.occupied, staff: tracks.staff.occupied, at }
      : undefined;
  return [{ events, occupancy }, next];
};

export const ReceptionStateServiceLive = (
  options: ReceptionStateServiceOptions,
): Layer.Layer<ReceptionStateService> =>
  Layer.effect(
    ReceptionStateService,
    Effect.gen(function* () {
      const zones = ZONES.filter((zone) => zone === "guest" || options.hasStaffZone);
      const modelRef = yield* Ref.make<Model>({
        tracks: { guest: emptyZoneTrack(), staff: emptyZoneTrack() },
        guestWaitStart: undefined,
        lastLabels: [],
        recentChanges: [],
      });
      const changesPubSub = yield* PubSub.unbounded<ZoneChangeEvent>();
      const occupancyPubSub = yield* PubSub.unbounded<ZoneOccupancySnapshot>();

      const logLowConfidence = (labels: ReadonlyArray<ZoneLabel>) =>
        Effect.forEach(
          zones,
          (zone) => {
            const label = labels.find((item) => item.zone === zone);
            return label === undefined || isConfident(label, options.occupancy)
              ? Effect.void
              : Effect.logInfo(`Low confidence label for ${zone}: ${label.confidence}`);
          },
          { discard: true },
        );

      return {
        current: Effect.map(Ref.get(modelRef), snapshotOf),
        changes: Stream.fromPubSub(changesPubSub),
        occupancy: Stream.fromPubSub(occupancyPubSub),
        observe: (labels) =>
          Effect.gen(function* () {
            yield* logLowConfidence(labels);
            const { events, occupancy } = yield* Ref.modify(modelRef, (model) =>
              step(model, labels, zones, options.occupancy),
            );
            yield* PubSub.publishAll(changesPubSub, events);
            if (occupancy !== undefined) {
              yield* PubSub.publish(occupancyPubSub, occupancy);
            }
          }),
      };
    }),
  );
