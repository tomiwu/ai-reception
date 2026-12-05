import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect";
import {
  emptyZoneTrack,
  isConfident,
  type OccupancyChange,
  type OccupancySettings,
  observe,
  type ZoneTrack,
} from "../core/occupancy.ts";
import {
  emptyStaffOccupancy,
  observeStaff,
  staffEffectiveOccupied,
  type StaffOccupancySettings,
  type StaffOccupancyState,
} from "../core/staffOccupancy.ts";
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
  readonly staff: StaffOccupancySettings;
  readonly hasStaffZone: boolean;
};

export type ObserveFrameMeta = {
  readonly staffBoxPresent: boolean;
};

export interface ReceptionStateServiceApi {
  readonly current: Effect.Effect<ReceptionSnapshot>;
  readonly changes: Stream.Stream<ZoneChangeEvent>;
  readonly occupancy: Stream.Stream<ZoneOccupancySnapshot>;
  readonly observe: (
    labels: ReadonlyArray<ObservedZoneLabel>,
    meta?: ObserveFrameMeta,
  ) => Effect.Effect<void>;
}

export class ReceptionStateService extends Context.Service<
  ReceptionStateService,
  ReceptionStateServiceApi
>()("ReceptionStateService") {}

type Tracks = Readonly<Record<Zone, ZoneTrack>>;

type Model = {
  readonly tracks: Tracks;
  readonly staffTrack: StaffOccupancyState;
  readonly guestWaitStart: number | undefined;
  readonly lastLabels: ReadonlyArray<ZoneLabel>;
  readonly recentChanges: ReadonlyArray<ZoneChangeEvent>;
};

type StepResult = {
  readonly events: ReadonlyArray<ZoneChangeEvent>;
  readonly occupancy: ZoneOccupancySnapshot | undefined;
};

const ZONES: ReadonlyArray<Zone> = ["guest", "staff"];

const staffOccupiedAt = (
  model: Model,
  at: number,
  staff: StaffOccupancySettings,
  hasStaffZone: boolean,
): boolean => (hasStaffZone ? staffEffectiveOccupied(model.staffTrack, at, staff) : false);

const stateOf = (
  model: Model,
  at: number,
  staff: StaffOccupancySettings,
  hasStaffZone: boolean,
): ReceptionState =>
  receptionStateOf({
    guest: model.tracks.guest.occupied,
    staff: staffOccupiedAt(model, at, staff, hasStaffZone),
  });

const snapshotOf = (
  model: Model,
  at: number,
  staff: StaffOccupancySettings,
  hasStaffZone: boolean,
): ReceptionSnapshot => ({
  state: stateOf(model, at, staff, hasStaffZone),
  guest: model.tracks.guest.occupied,
  staff: staffOccupiedAt(model, at, staff, hasStaffZone),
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
  staffSettings: StaffOccupancySettings,
  hasStaffZone: boolean,
  meta: ObserveFrameMeta | undefined,
): readonly [StepResult, Model] => {
  const at = labels.reduce((max, item) => Math.max(max, item.at), 0);
  const trackOf = (zone: Zone): ZoneTrack => {
    const before = model.tracks[zone];
    const label = labels.find((item) => item.zone === zone);
    return label !== undefined && zones.includes(zone) && zone === "guest" && label.reused !== true
      ? observe(before, label, settings)
      : before;
  };
  const tracks: Tracks = { guest: trackOf("guest"), staff: model.tracks.staff };
  const staffLabel = labels.find((item) => item.zone === "staff");
  const staffTrack =
    hasStaffZone && staffLabel !== undefined
      ? observeStaff(
          model.staffTrack,
          {
            label: staffLabel,
            staffBoxPresent: meta?.staffBoxPresent ?? false,
            reused: staffLabel.reused === true,
          },
          staffSettings,
        )
      : model.staffTrack;
  const staff = staffOccupiedAt({ ...model, tracks, staffTrack }, at, staffSettings, hasStaffZone);
  const staffBefore = staffOccupiedAt(model, at, staffSettings, hasStaffZone);
  const state = stateOf({ ...model, tracks, staffTrack }, at, staffSettings, hasStaffZone);
  const events: ZoneChangeEvent[] = [];
  if (tracks.guest.occupied !== model.tracks.guest.occupied) {
    events.push({
      at,
      zone: "guest",
      change: tracks.guest.occupied ? "occupied" : "empty",
      state,
    });
  }
  if (hasStaffZone && staff !== staffBefore) {
    events.push({
      at,
      zone: "staff",
      change: staff ? "occupied" : "empty",
      state,
    });
  }
  const waiting = tracks.guest.occupied && !staff;
  const next: Model = {
    tracks,
    staffTrack,
    guestWaitStart: waiting ? (model.guestWaitStart ?? at) : undefined,
    lastLabels: labels,
    recentChanges: [...model.recentChanges, ...events].slice(-RING_SIZE),
  };
  const occupancy = events.length > 0 ? { guest: tracks.guest.occupied, staff, at } : undefined;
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
        staffTrack: emptyStaffOccupancy(),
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

      const snapshotNow = Effect.gen(function* () {
        const model = yield* Ref.get(modelRef);
        const at = model.lastLabels.reduce((max, item) => Math.max(max, item.at), 0);
        return snapshotOf(model, at, options.staff, options.hasStaffZone);
      });

      return {
        current: snapshotNow,
        changes: Stream.fromPubSub(changesPubSub),
        occupancy: Stream.fromPubSub(occupancyPubSub),
        observe: (labels, meta) =>
          Effect.gen(function* () {
            yield* logLowConfidence(labels);
            const { events, occupancy } = yield* Ref.modify(modelRef, (model) =>
              step(
                model,
                labels,
                zones,
                options.occupancy,
                options.staff,
                options.hasStaffZone,
                meta,
              ),
            );
            yield* PubSub.publishAll(changesPubSub, events);
            if (occupancy !== undefined) {
              yield* PubSub.publish(occupancyPubSub, occupancy);
            }
          }),
      };
    }),
  );
