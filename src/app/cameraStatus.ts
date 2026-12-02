import { Clock, Duration, Effect, Ref, Stream } from "effect";
import type { FrameStreamStatus } from "../frames/frameStream.ts";
import type { CameraSignal } from "./VisitMachine.ts";

const isStale = (status: FrameStreamStatus, now: number, staleMs: number): boolean => {
  if (status.status === "failing") {
    return true;
  }
  const last = status.lastFrameAt;
  return last !== undefined && now - last >= staleMs;
};

export const cameraStatusStream = (
  status: Ref.Ref<FrameStreamStatus>,
  staleMs: number,
): Stream.Stream<CameraSignal> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const staleReported = yield* Ref.make(false);
      return Stream.tick(Duration.seconds(1)).pipe(
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const snapshot = yield* Ref.get(status);
            const stale = isStale(snapshot, now, staleMs);
            const wasReported = yield* Ref.get(staleReported);
            if (stale && !wasReported) {
              yield* Ref.set(staleReported, true);
              return { _tag: "CameraStale" as const, at: now };
            }
            if (!stale && wasReported) {
              yield* Ref.set(staleReported, false);
              return { _tag: "CameraOk" as const, at: now };
            }
            return undefined;
          }),
        ),
        Stream.flatMap((item) => (item === undefined ? Stream.empty : Stream.succeed(item))),
      );
    }),
  );
