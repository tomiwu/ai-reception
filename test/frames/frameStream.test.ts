import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Queue, Ref, Stream } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import {
  type Frame,
  type FrameSourceError,
  HttpStatus,
  Timeout,
} from "../../src/frames/FrameSource.ts";
import {
  FrameStreamStatusLive,
  FrameStreamStatusService,
} from "../../src/frames/FrameStreamStatus.ts";
import { FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import { makeFrameStream } from "../../src/frames/frameStream.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const secretPassword = "example-password";

const frame = (at: number): Frame => ({ jpeg: tinyJpeg, at });

const frameLayers = (script: ReadonlyArray<Frame | FrameSourceError>) =>
  Layer.merge(FrameSourceTest(script), FrameStreamStatusLive);

const withFrameLayers = <E, R>(
  script: ReadonlyArray<Frame | FrameSourceError>,
  run: Effect.Effect<void, E, R>,
) => run.pipe(Effect.provide(frameLayers(script)));

const collect = <E>(stream: Stream.Stream<Frame, E>, count: number) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Frame>();
    const fiber = yield* stream.pipe(
      Stream.take(count),
      Stream.runForEach((item) => Queue.offer(queue, item).pipe(Effect.asVoid)),
      Effect.forkDetach,
    );
    return { queue, fiber };
  });

describe("frameStream", () => {
  it.effect("emits the first frame immediately and the next after FRAME_SECONDS", () =>
    withFrameLayers(
      [frame(0), frame(2_000), frame(4_000)],
      Effect.gen(function* () {
        const { stream } = yield* makeFrameStream(2);
        const { queue, fiber } = yield* collect(stream, 2);

        yield* TestClock.adjust(1);
        assert.strictEqual(yield* Queue.size(queue), 1);
        yield* TestClock.adjust(1_998);
        assert.strictEqual(yield* Queue.size(queue), 1);
        yield* TestClock.adjust(1);

        const frames = [yield* Queue.take(queue), yield* Queue.take(queue)];
        assert.strictEqual(frames[0]?.at, 0);
        assert.strictEqual(frames[1]?.at, 2_000);
        yield* Fiber.join(fiber);
      }),
    ),
  );

  it.effect("waits 1 s, then 2 s, then 4 s before the next frame", () =>
    withFrameLayers(
      [new Timeout({}), new Timeout({}), new Timeout({}), frame(9)],
      Effect.gen(function* () {
        const frameStatus = yield* FrameStreamStatusService;
        const { stream } = yield* makeFrameStream(30);
        const { queue, fiber } = yield* collect(stream, 1);

        yield* TestClock.adjust(999);
        const early = yield* Ref.get(frameStatus.ref);
        assert.strictEqual(early.status, "failing");
        assert.strictEqual(early.lastError?._tag, "Timeout");
        assert.strictEqual(early.lastFrameAt, undefined);
        assert.strictEqual(yield* Queue.size(queue), 0);

        yield* TestClock.adjust(1);
        assert.strictEqual(yield* Queue.size(queue), 0);
        yield* TestClock.adjust(1_999);
        assert.strictEqual(yield* Queue.size(queue), 0);
        yield* TestClock.adjust(1);
        assert.strictEqual(yield* Queue.size(queue), 0);
        yield* TestClock.adjust(3_999);
        assert.strictEqual(yield* Queue.size(queue), 0);
        yield* TestClock.adjust(1);

        const next = yield* Queue.take(queue);
        assert.strictEqual(next.at, 9);
        const snapshot = yield* Ref.get(frameStatus.ref);
        assert.strictEqual(snapshot.status, "ok");
        assert.strictEqual(snapshot.lastFrameAt, 9);
        assert.strictEqual(snapshot.lastError, undefined);
        yield* Fiber.join(fiber);
      }),
    ),
  );

  it.effect("caps backoff at 60 s", () =>
    withFrameLayers(
      [
        new Timeout({}),
        new Timeout({}),
        new Timeout({}),
        new Timeout({}),
        new Timeout({}),
        new Timeout({}),
        new Timeout({}),
        frame(60),
      ],
      Effect.gen(function* () {
        const { stream } = yield* makeFrameStream(30);
        const { queue, fiber } = yield* collect(stream, 1);

        yield* TestClock.adjust(122_999);
        assert.strictEqual(yield* Queue.size(queue), 0);
        yield* TestClock.adjust(1);
        assert.strictEqual((yield* Queue.take(queue)).at, 60);
        yield* Fiber.join(fiber);
      }),
    ),
  );

  it.effect("resets backoff after a frame", () =>
    withFrameLayers(
      [new HttpStatus({ status: 503 }), frame(1), new HttpStatus({ status: 503 }), frame(2)],
      Effect.gen(function* () {
        const { stream } = yield* makeFrameStream(10);
        const { queue, fiber } = yield* collect(stream, 2);

        yield* TestClock.adjust(1_000);
        assert.strictEqual((yield* Queue.take(queue)).at, 1);
        yield* TestClock.adjust(10_000);
        yield* TestClock.adjust(999);
        assert.strictEqual(yield* Queue.size(queue), 0);
        yield* TestClock.adjust(1);
        assert.strictEqual((yield* Queue.take(queue)).at, 2);
        yield* Fiber.join(fiber);
      }),
    ),
  );

  it.effect("logs one failure line and does not include the password", () =>
    withFrameLayers(
      [new HttpStatus({ status: 500 }), frame(1)],
      Effect.gen(function* () {
        const { stream } = yield* makeFrameStream(2);
        const { queue, fiber } = yield* collect(stream, 1);

        yield* TestClock.adjust(999);
        assert.strictEqual(yield* Queue.size(queue), 0);
        const lines = yield* TestConsole.logLines;
        const text = lines.map(String).join("\n");
        assert.strictEqual(
          text.includes('{"event":"frame_capture_failed","error":"HttpStatus","status":500}'),
          true,
        );
        assert.strictEqual(text.includes(secretPassword), false);
        yield* TestClock.adjust(1);
        assert.strictEqual((yield* Queue.take(queue)).at, 1);
        yield* Fiber.join(fiber);
      }),
    ),
  );
});
