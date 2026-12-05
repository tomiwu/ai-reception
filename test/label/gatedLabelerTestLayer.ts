import { type Layer } from "effect";

// Merged gated-labeler test stacks do not infer with no open requirements in TypeScript 7.
export const asTestStack = <R, E = never>(layer: Layer.Layer<R, E, unknown>) =>
  layer as Layer.Layer<R, E, never>;
