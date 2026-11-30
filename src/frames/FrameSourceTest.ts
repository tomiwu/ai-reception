import { Effect, Layer, Ref } from "effect";
import { type Frame, FrameSource, type FrameSourceError } from "./FrameSource.js";

export type FrameScript = Frame | FrameSourceError;

const isError = (entry: FrameScript): entry is FrameSourceError => "_tag" in entry;

export const FrameSourceTest = (script: ReadonlyArray<FrameScript>) =>
  Layer.effect(
    FrameSource,
    Effect.gen(function* () {
      const index = yield* Ref.make(0);

      const capture = (): Effect.Effect<Frame, FrameSourceError> =>
        Effect.gen(function* () {
          const position = yield* Ref.getAndUpdate(index, (n) => n + 1);
          const entry = script[position];
          if (entry === undefined) {
            return yield* Effect.die("FrameSourceTest script ended");
          }
          if (isError(entry)) {
            return yield* Effect.fail(entry);
          }
          return entry;
        });

      return { capture };
    }),
  );
