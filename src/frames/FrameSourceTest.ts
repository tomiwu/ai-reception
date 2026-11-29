import { Effect, Layer, Ref } from "effect";
import { FrameSource, type Frame, type FrameSourceError } from "./FrameSource.js";

export type FrameScript = Frame | FrameSourceError;

const isFrame = (entry: FrameScript): entry is Frame => "jpeg" in entry;

export const FrameSourceTest = (script: ReadonlyArray<FrameScript>) =>
  Layer.effect(
    FrameSource,
    Effect.gen(function* () {
      const index = yield* Ref.make(0);

      const capture = (): Effect.Effect<Frame, FrameSourceError> =>
        Effect.gen(function* () {
          const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const position = yield* Ref.getAndUpdate(index, (n) => n + 1);
          const entry = script[position];
          if (entry === undefined) {
            return yield* Effect.die("FrameSourceTest script ended");
          }
          if (!isFrame(entry)) {
            return yield* Effect.fail(entry);
          }
          return { jpeg: entry.jpeg, at: entry.at === 0 ? at : entry.at };
        });

      return { capture };
    }),
  );
