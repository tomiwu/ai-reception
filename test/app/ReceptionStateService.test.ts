import { assert, describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
  type ZoneChangeEvent,
  type ZoneOccupancySnapshot,
} from "../../src/app/ReceptionStateService.ts";
import type { Zone } from "../../src/core/zones.ts";
import type { ZoneLabel } from "../../src/label/Labeler.ts";

const label = (zone: Zone, persons: number, at: number, confidence = 0.9): ZoneLabel => ({
  zone,
  persons,
  confidence,
  model: "test",
  at,
});

const defaultStaff = {
  minConfidence: 0.5,
  emptyFrames: 4,
  memoryMs: 45_000,
} as const;

const layer = (hasStaffZone: boolean) =>
  ReceptionStateServiceLive({
    occupancy: { occupiedFrames: 2, emptyFrames: 2, minConfidence: 0.5 },
    staff: defaultStaff,
    hasStaffZone,
  });

const collect = <A>(stream: Stream.Stream<A>) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<A>();
    const fiber = yield* Stream.runForEach(stream, (item) => Queue.offer(queue, item)).pipe(
      Effect.forkDetach,
    );
    yield* Effect.yieldNow;
    return { queue, fiber };
  });

describe("ReceptionStateService", () => {
  it.effect("keeps staff false when there is no staff zone", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      yield* service.observe([label("guest", 1, 0), label("staff", 1, 0)]);
      yield* service.observe([label("guest", 1, 1000), label("staff", 1, 1000)]);
      const snap = yield* service.current;
      expect(snap.guest).toBe(true);
      expect(snap.staff).toBe(false);
      expect(snap.state).toBe("GUEST_WAITING");
      expect(snap.recentChanges.map((event) => event.zone)).toEqual(["guest"]);
    }).pipe(Effect.provide(layer(false))),
  );

  it.effect("changes nothing on low confidence labels", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      yield* service.observe([label("guest", 1, 0, 0.2)]);
      yield* service.observe([label("guest", 1, 1000, 0.2)]);
      const snap = yield* service.current;
      expect(snap.state).toBe("EMPTY");
      expect(snap.recentChanges).toEqual([]);
      expect(snap.lastLabels).toEqual([label("guest", 1, 1000, 0.2)]);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("records at most 50 occupancy changes in the ring buffer", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      let time = 0;
      for (let cycle = 0; cycle < 30; cycle += 1) {
        for (const persons of [1, 1, 0, 0]) {
          yield* service.observe([label("guest", persons, time)]);
          time += 1000;
        }
      }
      const snap = yield* service.current;
      expect(snap.recentChanges.length).toBe(50);
      expect(snap.recentChanges.at(-1)).toEqual({
        at: time - 1000,
        zone: "guest",
        change: "empty",
        state: "EMPTY",
      });
    }).pipe(Effect.provide(layer(false))),
  );

  it.effect("streams changes with the state after the whole frame", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      const { queue, fiber } = yield* collect<ZoneChangeEvent>(service.changes);
      const frame = (guest: number, staff: number) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(1500);
          const now = yield* Clock.currentTimeMillis;
          yield* service.observe([label("guest", guest, now), label("staff", staff, now)]);
        });

      // A staff=1 label marks staff at once. The guest needs two frames.
      yield* frame(1, 0);
      yield* frame(1, 1);
      const guest = yield* Queue.take(queue);
      const staff = yield* Queue.take(queue);
      assert.deepStrictEqual(guest, {
        at: 3000,
        zone: "guest",
        change: "occupied",
        state: "SERVING",
      });
      assert.deepStrictEqual(staff, {
        at: 3000,
        zone: "staff",
        change: "occupied",
        state: "SERVING",
      });
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("starts the guest wait when the staff zone becomes empty", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      yield* service.observe([label("guest", 1, 0), label("staff", 1, 0)]);
      yield* service.observe([label("guest", 1, 1000), label("staff", 1, 1000)]);
      expect((yield* service.current).guestWaitStart).toBeUndefined();

      yield* service.observe([label("guest", 1, 2000), label("staff", 0, 2000)]);
      yield* service.observe([label("guest", 1, 3000), label("staff", 0, 3000)]);
      yield* service.observe([label("guest", 1, 4000), label("staff", 0, 4000)]);
      const waiting = yield* service.current;
      expect(waiting.state).toBe("GUEST_WAITING");
      expect(waiting.guestWaitStart).toBe(2000);

      yield* service.observe([label("guest", 0, 5000), label("staff", 0, 5000)]);
      yield* service.observe([label("guest", 0, 6000), label("staff", 0, 6000)]);
      expect((yield* service.current).guestWaitStart).toBeUndefined();
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("streams staff empty only on a confident staff=0 label", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      const { queue, fiber } = yield* collect<ZoneOccupancySnapshot>(service.occupancy);
      const miss = (at: number) =>
        service.observe([
          label("guest", 0, at),
          { ...label("staff", 0, at, 0.2), source: "person_filter" },
        ]);
      yield* service.observe([label("guest", 0, 0), label("staff", 1, 0)], {
        staffBoxPresent: true,
      });
      assert.deepStrictEqual(yield* Queue.take(queue), { guest: false, staff: true, at: 0 });
      for (const at of [2000, 4000, 6000, 8000, 46_000]) {
        yield* miss(at);
      }
      assert.strictEqual(yield* Queue.size(queue), 0);
      expect((yield* service.current).staff).toBe(true);

      yield* service.observe([label("guest", 0, 48_000), label("staff", 0, 48_000)]);
      yield* service.observe([label("guest", 0, 50_000), label("staff", 0, 50_000)]);
      assert.deepStrictEqual(yield* Queue.take(queue), { guest: false, staff: false, at: 48_000 });
      expect((yield* service.current).state).toBe("EMPTY");
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("does not debounce occupancy when every label is reused", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      const { queue, fiber } = yield* collect<ZoneOccupancySnapshot>(service.occupancy);
      const fresh = label("guest", 1, 0);
      yield* service.observe([fresh]);
      yield* service.observe([label("guest", 1, 2000)]);
      yield* Queue.take(queue);
      yield* service.observe([{ ...fresh, at: 3000, reused: true }]);
      yield* service.observe([{ ...label("guest", 1, 4000), reused: true }]);
      assert.strictEqual(yield* Queue.size(queue), 0);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer(false))),
  );

  it.effect("emits debounced occupancy on the occupancy stream", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      const { queue, fiber } = yield* collect<ZoneOccupancySnapshot>(service.occupancy);

      yield* service.observe([label("guest", 1, 0)]);
      yield* service.observe([label("guest", 1, 2000)]);
      yield* service.observe([label("guest", 1, 2500)]);
      yield* service.observe([label("guest", 0, 3000)]);
      yield* service.observe([label("guest", 0, 4000)]);
      assert.deepStrictEqual(yield* Queue.take(queue), { guest: true, staff: false, at: 2000 });
      assert.deepStrictEqual(yield* Queue.take(queue), { guest: false, staff: false, at: 4000 });
      assert.strictEqual(yield* Queue.size(queue), 0);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer(false))),
  );
});
