import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Ref, type Scope, Stream } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { HttpStatus, Timeout, type Frame } from "../../src/frames/FrameSource.js";
import { FrameSourceTest } from "../../src/frames/FrameSourceTest.js";
import {
  logFrameCaptureError,
  makeFrameStream,
  retryDelayForFailure,
} from "../../src/frames/frameStream.js";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const frame = (at: number): Frame => ({ jpeg: tinyJpeg, at });

const secretPassword = "example-password";

describe("frameStream", () => {
  it.effect(
    "emits frames every FRAME_SECONDS",
    () =>
      Effect.gen(function* () {
        const script = [frame(1), frame(2), frame(3)];
        const { stream } = yield* makeFrameStream(2).pipe(Effect.provide(FrameSourceTest(script)));
        const fiber = yield* Effect.forkDetach(Stream.runCollect(stream.pipe(Stream.take(2))));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(2_000);
        const first = yield* Fiber.join(fiber);
        assert.strictEqual(first.length, 2);
        assert.strictEqual(first[0]?.at, 1);
        assert.strictEqual(first[1]?.at, 2);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it("backoff delays match exponential cap", () => {
    assert.strictEqual(Duration.toMillis(retryDelayForFailure(1)), 1000);
    assert.strictEqual(Duration.toMillis(retryDelayForFailure(2)), 2000);
    assert.strictEqual(Duration.toMillis(retryDelayForFailure(3)), 4000);
    assert.strictEqual(Duration.toMillis(retryDelayForFailure(20)), 60_000);
  });

  it.effect(
    "retries after errors and recovers",
    () =>
      Effect.gen(function* () {
        const script = [new Timeout({}), frame(10), frame(11)];
        const { stream, status } = yield* makeFrameStream(2).pipe(
          Effect.provide(FrameSourceTest(script)),
        );
        const collect = yield* Effect.forkDetach(Stream.runCollect(stream.pipe(Stream.take(2))));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1_000);
        yield* TestClock.adjust(2_000);
        const frames = yield* Fiber.join(collect);
        assert.strictEqual(frames.length, 2);
        const snapshot = yield* Ref.get(status);
        assert.strictEqual(snapshot.health, "ok");
        assert.strictEqual(snapshot.lastFrameAt, 11);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "tracks failing status while errors continue",
    () =>
      Effect.gen(function* () {
        const script = [new HttpStatus({ status: 503 }), new HttpStatus({ status: 503 }), frame(5)];
        const { stream, status } = yield* makeFrameStream(1).pipe(
          Effect.provide(FrameSourceTest(script)),
        );
        const collect = yield* Effect.forkDetach(Stream.runCollect(stream.pipe(Stream.take(1))));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1);
        const mid = yield* Ref.get(status);
        assert.strictEqual(mid.health, "failing");
        assert.strictEqual(mid.lastError?._tag, "HttpStatus");
        yield* Fiber.interrupt(collect);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "logs never contain the password",
    () =>
      Effect.gen(function* () {
        yield* logFrameCaptureError(new HttpStatus({ status: 500 }));
        const lines = yield* TestConsole.warnLines;
        const text = lines.map(String).join("\n");
        assert.ok(!text.includes(secretPassword));
      }).pipe(Effect.provide(TestConsole.layer)) as unknown as Effect.Effect<
        void,
        never,
        Scope.Scope
      >,
  );
});
