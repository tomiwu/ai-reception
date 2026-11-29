import { Duration, Effect, Option, Ref, Schedule, Stream } from "effect";
import { FrameSource, type Frame, type FrameSourceError } from "./FrameSource.js";

export type FrameStreamStatus = {
  readonly health: "ok" | "failing";
  readonly lastFrameAt: number | undefined;
  readonly lastError: FrameSourceError | undefined;
};

const initialStatus = (): FrameStreamStatus => ({
  health: "ok",
  lastFrameAt: undefined,
  lastError: undefined,
});

/** Delay after N consecutive failures (exponential from 1 s, capped at 60 s). */
export const retryDelayForFailure = (failures: number): Duration.Duration => {
  const exponent = Math.max(0, failures - 1);
  const millis = Math.min(60_000, 1000 * 2 ** exponent);
  return Duration.millis(millis);
};

export const frameErrorTag = (error: FrameSourceError): string => error._tag;

export const logFrameCaptureError = (error: FrameSourceError): Effect.Effect<void> => {
  const payload: Record<string, string | number> = {
    event: "frame_capture_failed",
    error: frameErrorTag(error),
  };
  if (error._tag === "HttpStatus") {
    payload.status = error.status;
  }
  if (error._tag === "Network") {
    payload.reason = error.reason;
  }
  return Effect.logWarning(JSON.stringify(payload));
};

type PaginateState = { readonly failures: number; readonly waitBeforeCapture: boolean };

export const makeFrameStream = (
  frameSeconds: number,
): Effect.Effect<
  { readonly stream: Stream.Stream<Frame>; readonly status: Ref.Ref<FrameStreamStatus> },
  never,
  FrameSource
> =>
  Effect.gen(function* () {
    const source = yield* FrameSource;
    const status = yield* Ref.make<FrameStreamStatus>(initialStatus());

    const stream: Stream.Stream<Frame> = Stream.paginate(
      { failures: 0, waitBeforeCapture: false } satisfies PaginateState,
      (state: PaginateState) =>
        Effect.gen(function* () {
          if (state.waitBeforeCapture) {
            yield* Effect.sleep(Duration.seconds(frameSeconds));
          }
          return yield* source.capture().pipe(
            Effect.matchEffect({
              onSuccess: (frame) =>
                Effect.gen(function* () {
                  yield* Ref.update(status, () => ({
                    health: "ok" as const,
                    lastFrameAt: frame.at,
                    lastError: undefined,
                  }));
                  return [
                    [frame],
                    Option.some({
                      failures: 0,
                      waitBeforeCapture: true,
                    } satisfies PaginateState),
                  ] as const;
                }),
              onFailure: (error) =>
                Effect.gen(function* () {
                  yield* logFrameCaptureError(error);
                  yield* Ref.update(status, (current) => ({
                    health: "failing" as const,
                    lastFrameAt: current.lastFrameAt,
                    lastError: error,
                  }));
                  const failures = state.failures + 1;
                  yield* Effect.sleep(retryDelayForFailure(failures));
                  return [
                    [],
                    Option.some({
                      failures,
                      waitBeforeCapture: false,
                    } satisfies PaginateState),
                  ] as const;
                }),
            }),
          );
        }),
    );

    return { stream, status };
  });

export const captureSpacingSchedule = (frameSeconds: number) =>
  Schedule.spaced(Duration.seconds(frameSeconds));
