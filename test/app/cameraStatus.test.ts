import { assert, describe, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { cameraStatusStream } from "../../src/app/cameraStatus.ts";
import type { CameraSignal } from "../../src/app/VisitMachine.ts";
import type { FrameStreamStatus } from "../../src/frames/frameStream.ts";

const failing = (lastFrameAt: number | undefined): FrameStreamStatus => ({
  status: "failing",
  lastFrameAt,
  lastError: undefined,
});

const ok = (lastFrameAt: number): FrameStreamStatus => ({
  status: "ok",
  lastFrameAt,
  lastError: undefined,
});

describe("cameraStatusStream", () => {
  it.effect("reports stale from the last frame time, then once when the camera recovers", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make(failing(0));
      const queue = yield* Queue.unbounded<CameraSignal>();
      const fiber = yield* cameraStatusStream(status, 30_000).pipe(
        Stream.runForEach((signal) => Queue.offer(queue, signal).pipe(Effect.asVoid)),
        Effect.forkDetach,
      );

      yield* Effect.yieldNow;
      yield* TestClock.adjust(29_000);
      assert.strictEqual(yield* Queue.size(queue), 0);

      yield* TestClock.adjust(1_000);
      assert.deepStrictEqual(yield* Queue.take(queue), { _tag: "CameraStale", at: 30_000 });

      yield* Ref.set(status, ok(30_000));
      yield* TestClock.adjust(1_000);
      assert.deepStrictEqual(yield* Queue.take(queue), { _tag: "CameraOk", at: 31_000 });
      yield* Ref.set(status, ok(31_000));
      yield* TestClock.adjust(10_000);
      assert.strictEqual(yield* Queue.size(queue), 0);

      const recoveredAt = yield* Clock.currentTimeMillis;
      yield* Ref.set(status, failing(recoveredAt));
      yield* TestClock.adjust(29_000);
      assert.strictEqual(yield* Queue.size(queue), 0);
      yield* TestClock.adjust(1_000);
      const again = yield* Queue.take(queue);
      assert.strictEqual(again._tag, "CameraStale");
      assert.strictEqual(again.at, recoveredAt + 30_000);

      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("stays quiet when a capture fails but a frame is still recent", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make(ok(0));
      const queue = yield* Queue.unbounded<CameraSignal>();
      const fiber = yield* cameraStatusStream(status, 30_000).pipe(
        Stream.runForEach((signal) => Queue.offer(queue, signal).pipe(Effect.asVoid)),
        Effect.forkDetach,
      );

      yield* Effect.yieldNow;
      yield* TestClock.adjust(10_000);
      yield* Ref.set(status, failing(10_000));
      yield* TestClock.adjust(19_000);
      assert.strictEqual(yield* Queue.size(queue), 0);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
