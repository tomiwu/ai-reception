import { Context, Effect, Layer, Ref } from "effect";
import type { FrameStreamStatus as FrameStreamStatusSnapshot } from "./frameStream.ts";

const initialSnapshot: FrameStreamStatusSnapshot = {
  status: "ok",
  lastFrameAt: undefined,
  lastError: undefined,
};

export class FrameStreamStatusService extends Context.Service<
  FrameStreamStatusService,
  {
    readonly snapshot: Effect.Effect<FrameStreamStatusSnapshot>;
    readonly ref: Ref.Ref<FrameStreamStatusSnapshot>;
  }
>()("FrameStreamStatusService") {}

export const FrameStreamStatusLive = Layer.effect(
  FrameStreamStatusService,
  Effect.gen(function* () {
    const ref = yield* Ref.make<FrameStreamStatusSnapshot>(initialSnapshot);
    return {
      snapshot: Ref.get(ref),
      ref,
    };
  }),
);
