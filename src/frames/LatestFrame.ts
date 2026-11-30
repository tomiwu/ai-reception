import { Context, Layer, Option, Ref } from "effect";
import type { Frame } from "./FrameSource.ts";

export class LatestFrame extends Context.Service<LatestFrame, Ref.Ref<Option.Option<Frame>>>()(
  "LatestFrame",
) {}

export const LatestFrameLive: Layer.Layer<LatestFrame> = Layer.effect(
  LatestFrame,
  Ref.make(Option.none()),
);
