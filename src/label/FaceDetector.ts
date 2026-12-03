import { Context, Data, type Effect } from "effect";
import type { FaceBox } from "../core/faceBlur.ts";

export class FaceDetectorError extends Data.TaggedError("FaceDetectorError")<{
  readonly reason: string;
}> {}

export class FaceDetector extends Context.Service<
  FaceDetector,
  {
    readonly detect: (
      frameJpeg: Uint8Array,
    ) => Effect.Effect<ReadonlyArray<FaceBox>, FaceDetectorError>;
    readonly modelName: string;
  }
>()("FaceDetector") {}
