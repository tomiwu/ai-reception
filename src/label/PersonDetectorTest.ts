import { Context, Effect, Layer, Ref } from "effect";
import type { PersonBox } from "../core/personFilter.ts";
import { PersonDetector, type PersonDetectorError } from "./PersonDetector.ts";

export type PersonDetectorScriptEntry = ReadonlyArray<PersonBox> | PersonDetectorError;

const isError = (entry: PersonDetectorScriptEntry): entry is PersonDetectorError => "_tag" in entry;

export class PersonDetectorTestRecorder extends Context.Service<
  PersonDetectorTestRecorder,
  {
    readonly callCount: Effect.Effect<number>;
    readonly clear: Effect.Effect<void>;
  }
>()("PersonDetectorTestRecorder") {}

export const PersonDetectorTest = (script: ReadonlyArray<PersonDetectorScriptEntry>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const index = yield* Ref.make(0);
      const calls = yield* Ref.make(0);

      const detect = (
        _frameJpeg: Uint8Array,
      ): Effect.Effect<ReadonlyArray<PersonBox>, PersonDetectorError> =>
        Effect.gen(function* () {
          yield* Ref.update(calls, (value) => value + 1);
          const position = yield* Ref.getAndUpdate(index, (value) => value + 1);
          const entry = script[position];
          if (entry === undefined) {
            return [];
          }
          if (isError(entry)) {
            return yield* Effect.fail(entry);
          }
          return entry;
        });

      return Context.make(PersonDetector, {
        detect,
        modelName: "yolox-nano-onnx",
      }).pipe(
        Context.add(PersonDetectorTestRecorder, {
          callCount: Ref.get(calls),
          clear: Effect.gen(function* () {
            yield* Ref.set(index, 0);
            yield* Ref.set(calls, 0);
          }),
        }),
      );
    }),
  );
