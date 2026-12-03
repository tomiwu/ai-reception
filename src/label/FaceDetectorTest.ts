import { Context, Effect, Layer, Ref } from "effect";
import type { FaceBox } from "../core/faceBlur.ts";
import { FaceDetector, type FaceDetectorError } from "./FaceDetector.ts";

export type FaceDetectorScriptEntry = ReadonlyArray<FaceBox> | FaceDetectorError;

const isError = (entry: FaceDetectorScriptEntry): entry is FaceDetectorError => "_tag" in entry;

export class FaceDetectorTestRecorder extends Context.Service<
  FaceDetectorTestRecorder,
  { readonly callCount: Effect.Effect<number> }
>()("FaceDetectorTestRecorder") {}

export const FaceDetectorTest = (script: ReadonlyArray<FaceDetectorScriptEntry>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);

      const detect = (_frameJpeg: Uint8Array) =>
        Effect.flatMap(
          Ref.getAndUpdate(calls, (value) => value + 1),
          (position) => {
            const entry = script[position] ?? [];
            return isError(entry) ? Effect.fail(entry) : Effect.succeed(entry);
          },
        );

      return Context.make(FaceDetector, { detect, modelName: "yunet-test" }).pipe(
        Context.add(FaceDetectorTestRecorder, { callCount: Ref.get(calls) }),
      );
    }),
  );
