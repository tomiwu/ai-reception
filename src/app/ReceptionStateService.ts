import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect";
import {
  emptyZoneTrack,
  observe,
  occupancyChange,
  type OccupancySettings,
  type ZoneTrack,
} from "../core/occupancy.js";
import { receptionStateOf, type ReceptionState } from "../core/receptionState.js";
import type { ZoneLabel } from "../label/Labeler.js";

const RING_SIZE = 50;

export type OccupancyChange = "occupied" | "empty";

export type ZoneChangeEvent = {
  readonly at: number;
  readonly zone: "guest" | "staff";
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
  readonly changes: PubSub.PubSub<ZoneChangeEvent>;
  readonly occupancy: Stream.Stream<ZoneOccupancySnapshot>;
  readonly observe: (labels: ReadonlyArray<ZoneLabel>) => Effect.Effect<void>;
}

export class ReceptionStateService extends Context.Service<
  ReceptionStateService,
  ReceptionStateServiceApi
>()("ReceptionStateService") {}

const labelForZone = (
  labels: ReadonlyArray<ZoneLabel>,
  zone: "guest" | "staff",
): ZoneLabel | undefined => labels.find((item) => item.zone === zone);

const pushRing = (
  ring: ReadonlyArray<ZoneChangeEvent>,
  event: ZoneChangeEvent,
): ReadonlyArray<ZoneChangeEvent> => {
  const next = [...ring, event];
  if (next.length <= RING_SIZE) {
    return next;
  }
  return next.slice(next.length - RING_SIZE);
};

const staffOccupied = (hasStaffZone: boolean, staff: ZoneTrack): boolean =>
  hasStaffZone ? staff.occupied : false;

const guestWaitStartFor = (
  guest: ZoneTrack,
  staffOccupiedNow: boolean,
  previous: number | undefined,
): number | undefined => {
  if (guest.occupied && !staffOccupiedNow) {
    return previous ?? guest.since;
  }
  return undefined;
};

export const ReceptionStateServiceLive = (
  options: ReceptionStateServiceOptions,
): Layer.Layer<ReceptionStateService> =>
  Layer.effect(
    ReceptionStateService,
    Effect.gen(function* () {
      const guestRef = yield* Ref.make(emptyZoneTrack());
      const staffRef = yield* Ref.make(emptyZoneTrack());
      const changesRef = yield* Ref.make<ReadonlyArray<ZoneChangeEvent>>([]);
      const labelsRef = yield* Ref.make<ReadonlyArray<ZoneLabel>>([]);
      const waitStartRef = yield* Ref.make<number | undefined>(undefined);
      const changesPubSub = yield* PubSub.unbounded<ZoneChangeEvent>();
      const occupancyPubSub = yield* PubSub.unbounded<ZoneOccupancySnapshot>();

      const readZones = Effect.gen(function* () {
        const guest = yield* Ref.get(guestRef);
        const staffTrack = yield* Ref.get(staffRef);
        const staff = staffOccupied(options.hasStaffZone, staffTrack);
        return { guest, staffTrack, staff } as const;
      });

      const snapshot = Effect.gen(function* () {
        const { guest, staff } = yield* readZones;
        const guestWaitStart = yield* Ref.get(waitStartRef);
        const lastLabels = yield* Ref.get(labelsRef);
        const recentChanges = yield* Ref.get(changesRef);
        const state = receptionStateOf({ guest: guest.occupied, staff });
        return {
          state,
          guest: guest.occupied,
          staff,
          guestWaitStart,
          lastLabels,
          recentChanges,
        } satisfies ReceptionSnapshot;
      });

      const applyZone = (
        zone: "guest" | "staff",
        trackRef: Ref.Ref<ZoneTrack>,
        zoneLabel: ZoneLabel | undefined,
        at: number,
      ) =>
        Effect.gen(function* () {
          if (zoneLabel === undefined) {
            return;
          }
          if (zoneLabel.confidence < options.occupancy.minConfidence) {
            yield* Effect.logInfo(`Low confidence label for ${zone}: ${zoneLabel.confidence}`);
            return;
          }
          const before = yield* Ref.get(trackRef);
          const after = observe(
            before,
            {
              persons: zoneLabel.persons,
              confidence: zoneLabel.confidence,
              at: zoneLabel.at,
            },
            options.occupancy,
          );
          if (
            before.occupied === after.occupied &&
            before.personStreak === after.personStreak &&
            before.emptyStreak === after.emptyStreak
          ) {
            return;
          }
          yield* Ref.set(trackRef, after);
          const change = occupancyChange(before, after);
          if (change === undefined) {
            return;
          }
          const { guest, staff } = yield* readZones;
          const state = receptionStateOf({ guest: guest.occupied, staff });
          const event: ZoneChangeEvent = { at, zone, change, state };
          yield* Ref.update(changesRef, (items) => pushRing(items, event));
          yield* PubSub.publish(changesPubSub, event);
        });

      const publishOccupancy = (at: number) =>
        Effect.gen(function* () {
          const { guest, staff } = yield* readZones;
          yield* PubSub.publish(occupancyPubSub, { guest: guest.occupied, staff, at });
          const previous = yield* Ref.get(waitStartRef);
          yield* Ref.set(waitStartRef, guestWaitStartFor(guest, staff, previous));
        });

      return {
        current: snapshot,
        changes: changesPubSub,
        occupancy: Stream.fromPubSub(occupancyPubSub),
        observe: (labels) =>
          Effect.gen(function* () {
            yield* Ref.set(labelsRef, labels);
            const at = labels.reduce((max, item) => Math.max(max, item.at), 0);
            const guestBefore = (yield* Ref.get(guestRef)).occupied;
            const staffBefore = staffOccupied(options.hasStaffZone, yield* Ref.get(staffRef));
            yield* applyZone("guest", guestRef, labelForZone(labels, "guest"), at);
            if (options.hasStaffZone) {
              yield* applyZone("staff", staffRef, labelForZone(labels, "staff"), at);
            }
            const guestAfter = (yield* Ref.get(guestRef)).occupied;
            const staffAfter = staffOccupied(options.hasStaffZone, yield* Ref.get(staffRef));
            if (guestBefore !== guestAfter || staffBefore !== staffAfter) {
              yield* publishOccupancy(at);
            }
          }),
      };
    }),
  );
