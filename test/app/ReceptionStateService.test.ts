import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, PubSub, Queue, Stream } from "effect";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.js";
import type { OccupancySettings } from "../../src/core/occupancy.js";
import type { ZoneLabel } from "../../src/label/Labeler.js";

const occupancySettings: OccupancySettings = {
  occupiedFrames: 2,
  emptyFrames: 2,
  minConfidence: 0.5,
};

const label = (
  zone: "guest" | "staff",
  persons: number,
  at: number,
  confidence = 0.9,
): ZoneLabel => ({
  zone,
  persons,
  confidence,
  model: "test",
  at,
});

const layer = (hasStaffZone: boolean) =>
  ReceptionStateServiceLive({
    occupancy: occupancySettings,
    hasStaffZone,
  });

describe("ReceptionStateService", () => {
  it.effect("keeps staff false when there is no staff zone", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      yield* service.observe([label("guest", 1, 0)]);
      yield* service.observe([label("guest", 1, 1000)]);
      const snap = yield* service.current;
      expect(snap.guest).toBe(true);
      expect(snap.staff).toBe(false);
      expect(snap.state).toBe("GUEST_WAITING");
    }).pipe(Effect.provide(layer(false))),
  );

  it.effect("records at most 50 occupancy changes in the ring buffer", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      let time = 0;
      for (let cycle = 0; cycle < 30; cycle += 1) {
        yield* service.observe([label("guest", 1, time)]);
        time += 1000;
        yield* service.observe([label("guest", 1, time)]);
        time += 1000;
        yield* service.observe([label("guest", 0, time)]);
        time += 1000;
        yield* service.observe([label("guest", 0, time)]);
        time += 1000;
      }
      const snap = yield* service.current;
      expect(snap.recentChanges.length).toBe(50);
    }).pipe(Effect.provide(layer(false))),
  );

  it.effect("publishes occupancy changes on the changes PubSub", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ReceptionStateService;
        const sub = yield* PubSub.subscribe(service.changes);
        yield* service.observe([label("guest", 1, 0)]);
        yield* service.observe([label("guest", 1, 1000)]);
        const first = yield* PubSub.take(sub);
        assert.strictEqual(first.zone, "guest");
        assert.strictEqual(first.change, "occupied");
        assert.strictEqual(first.state, "GUEST_WAITING");
        assert.strictEqual(first.at, 1000);
      }),
    ).pipe(Effect.provide(layer(false))),
  );

  it.effect("emits debounced guest occupancy on the occupancy stream", () =>
    Effect.gen(function* () {
      const service = yield* ReceptionStateService;
      const queue = yield* Queue.unbounded<{
        readonly guest: boolean;
        readonly staff: boolean;
        readonly at: number;
      }>();
      const fiber = yield* Stream.runForEach(service.occupancy, (item) =>
        Queue.offer(queue, item),
      ).pipe(Effect.forkDetach);

      yield* Effect.yieldNow;
      yield* service.observe([label("guest", 1, 0)]);
      yield* service.observe([label("guest", 1, 2000)]);
      const first = yield* Queue.take(queue);
      expect(first.guest).toBe(true);
      expect(first.at).toBe(2000);

      yield* service.observe([label("guest", 0, 3000)]);
      yield* service.observe([label("guest", 0, 4000)]);
      const second = yield* Queue.take(queue);
      expect(second.guest).toBe(false);
      expect(second.at).toBe(4000);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer(false))),
  );
});
