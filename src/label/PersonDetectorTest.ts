import { Context, Effect, Layer, Ref } from "effect";
import type { PersonBox } from "../core/personFilter.ts";
import { PersonDetector, type PersonDetectorError } from "./PersonDetector.ts";

// Boxes for one frame, or an error. After the end of the script, each frame has no box.
export type PersonDetectorScriptEntry = ReadonlyArray<PersonBox> | PersonDetectorError;

const isError = (entry: PersonDetectorScriptEntry): entry is PersonDetectorError => "_tag" in entry;

export class PersonDetectorTestRecorder extends Context.Service<
  PersonDetectorTestRecorder,
  { readonly callCount: Effect.Effect<number> }
>()("PersonDetectorTestRecorder") {}

export const PersonDetectorTest = (script: ReadonlyArray<PersonDetectorScriptEntry>) =>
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

      return Context.make(PersonDetector, { detect, modelName: "yolox-nano-onnx" }).pipe(
        Context.add(PersonDetectorTestRecorder, { callCount: Ref.get(calls) }),
      );
    }),
  );
