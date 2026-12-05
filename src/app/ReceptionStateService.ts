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
import {
  emptyStaffOccupancy,
  observeStaff,
  type StaffLabelObservation,
  type StaffOccupancySettings,
  type StaffOccupancyState,
  staffEffectiveOccupied,
} from "../core/staffOccupancy.ts";
import type { Zone } from "../core/zones.ts";
import type { ZoneLabel } from "../label/Labeler.ts";

export type ObservedZoneLabel = ZoneLabel & {
  readonly reused?: boolean;
  readonly source?: StaffLabelObservation["source"];
};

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
  // The person detector found a box in the staff zone on this frame.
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

type Model = {
  readonly guestTrack: ZoneTrack;
  readonly staffTrack: StaffOccupancyState;
  // Staff presence after the memory rule, at the time of the last frame.
  readonly staff: boolean;
  readonly guestWaitStart: number | undefined;
  readonly lastLabels: ReadonlyArray<ZoneLabel>;
  readonly recentChanges: ReadonlyArray<ZoneChangeEvent>;
};

type StepResult = {
  readonly events: ReadonlyArray<ZoneChangeEvent>;
  readonly occupancy: ZoneOccupancySnapshot | undefined;
};

const stateOf = (model: Model): ReceptionState =>
  receptionStateOf({ guest: model.guestTrack.occupied, staff: model.staff });

const snapshotOf = (model: Model): ReceptionSnapshot => ({
  state: stateOf(model),
  guest: model.guestTrack.occupied,
  staff: model.staff,
  guestWaitStart: model.guestWaitStart,
  lastLabels: model.lastLabels,
  recentChanges: model.recentChanges,
});

const freshLabel = (labels: ReadonlyArray<ObservedZoneLabel>, zone: Zone) =>
  labels.find((item) => item.zone === zone && item.reused !== true);

const step = (
  model: Model,
  labels: ReadonlyArray<ObservedZoneLabel>,
  options: ReceptionStateServiceOptions,
  staffBoxPresent: boolean,
): readonly [StepResult, Model] => {
  const at = labels.reduce((max, item) => Math.max(max, item.at), 0);
  const guest = freshLabel(labels, "guest");
  const guestTrack =
    guest === undefined ? model.guestTrack : observe(model.guestTrack, guest, options.occupancy);
  // Without a staff zone, staff labels change nothing.
  const staffTrack = options.hasStaffZone
    ? observeStaff(
        model.staffTrack,
        { label: freshLabel(labels, "staff"), staffBoxPresent, at },
        options.staff,
      )
    : model.staffTrack;
  const staff = options.hasStaffZone && staffEffectiveOccupied(staffTrack, at, options.staff);
  const changed = { ...model, guestTrack, staffTrack, staff };
  const state = stateOf(changed);
  const events: ReadonlyArray<ZoneChangeEvent> = [
    { zone: "guest" as const, before: model.guestTrack.occupied, after: guestTrack.occupied },
    { zone: "staff" as const, before: model.staff, after: staff },
  ]
    .filter(({ before, after }) => before !== after)
    .map(({ zone, after }) => ({ at, zone, change: after ? "occupied" : "empty", state }));
  const waiting = guestTrack.occupied && !staff;
  const next: Model = {
    ...changed,
    guestWaitStart: waiting ? (model.guestWaitStart ?? at) : undefined,
    lastLabels: labels,
    recentChanges: [...model.recentChanges, ...events].slice(-RING_SIZE),
  };
  const occupancy = events.length > 0 ? { guest: guestTrack.occupied, staff, at } : undefined;
  return [{ events, occupancy }, next];
};

export const ReceptionStateServiceLive = (
  options: ReceptionStateServiceOptions,
): Layer.Layer<ReceptionStateService> =>
  Layer.effect(
    ReceptionStateService,
    Effect.gen(function* () {
      const zones: ReadonlyArray<Zone> = options.hasStaffZone ? ["guest", "staff"] : ["guest"];
      const modelRef = yield* Ref.make<Model>({
        guestTrack: emptyZoneTrack(),
        staffTrack: emptyStaffOccupancy(),
        staff: false,
        guestWaitStart: undefined,
        lastLabels: [],
        recentChanges: [],
      });
      const changesPubSub = yield* PubSub.unbounded<ZoneChangeEvent>();
      const occupancyPubSub = yield* PubSub.unbounded<ZoneOccupancySnapshot>();

      // A person_filter label has a fixed confidence, not a model score. Do not log it.
      const logLowConfidence = (labels: ReadonlyArray<ObservedZoneLabel>) =>
        Effect.forEach(
          zones,
          (zone) => {
            const label = labels.find((item) => item.zone === zone);
            return label === undefined ||
              label.source === "person_filter" ||
              isConfident(label, options.occupancy)
              ? Effect.void
              : Effect.logInfo(`Low confidence label for ${zone}: ${label.confidence}`);
          },
          { discard: true },
        );

      return {
        current: Effect.map(Ref.get(modelRef), snapshotOf),
        changes: Stream.fromPubSub(changesPubSub),
        occupancy: Stream.fromPubSub(occupancyPubSub),
        observe: (labels, meta) =>
          Effect.gen(function* () {
            yield* logLowConfidence(labels);
            const { events, occupancy } = yield* Ref.modify(modelRef, (model) =>
              step(model, labels, options, meta?.staffBoxPresent ?? false),
            );
            yield* PubSub.publishAll(changesPubSub, events);
            if (occupancy !== undefined) {
              yield* PubSub.publish(occupancyPubSub, occupancy);
            }
          }),
      };
    }),
  );
