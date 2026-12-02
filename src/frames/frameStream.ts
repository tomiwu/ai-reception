import { Duration, Effect, Ref, Schedule, Stream } from "effect";
import { FrameStreamStatusService } from "./FrameStreamStatus.ts";
import { type Frame, FrameSource, type FrameSourceError } from "./FrameSource.ts";

export type FrameStreamStatus = {
  readonly status: "ok" | "failing";
  readonly lastFrameAt: number | undefined;
  readonly lastError: FrameSourceError | undefined;
};

const backoff = Schedule.exponential(Duration.seconds(1)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(60))),
  ),
);

const logFrameCaptureError = (error: FrameSourceError): Effect.Effect<void> => {
  const fields: Record<string, string | number> = {
    event: "frame_capture_failed",
    error: error._tag,
  };
  if (error._tag === "HttpStatus") {
    fields.status = error.status;
  }
  if (error._tag === "Network") {
    fields.reason = error.reason;
  }
  return Effect.logWarning(JSON.stringify(fields));
};

export const makeFrameStream = (
  frameSeconds: number,
): Effect.Effect<
  {
    readonly stream: Stream.Stream<Frame, FrameSourceError>;
    readonly status: Ref.Ref<FrameStreamStatus>;
  },
  never,
  FrameSource | FrameStreamStatusService
> =>
  Effect.gen(function* () {
    const source = yield* FrameSource;
    const frameStatus = yield* FrameStreamStatusService;
    const status = frameStatus.ref;

    const oneFrame = source.capture().pipe(
      Effect.tap((frame) =>
        Ref.set(status, {
          status: "ok",
          lastFrameAt: frame.at,
          lastError: undefined,
        }),
      ),
      Effect.tapError((error) =>
        logFrameCaptureError(error).pipe(
          Effect.andThen(
            Ref.update(status, (current) => ({
              status: "failing" as const,
              lastFrameAt: current.lastFrameAt,
              lastError: error,
            })),
          ),
        ),
      ),
      Effect.retry(backoff),
    );

    const stream = Stream.fromEffect(oneFrame).pipe(
      Stream.repeat(Schedule.spaced(Duration.seconds(frameSeconds))),
    );

    return { stream, status: frameStatus.ref };
  });
