import { Context, Data, type Effect } from "effect";

export type Frame = {
  readonly jpeg: Uint8Array;
  readonly at: number;
};

export class Unauthorized extends Data.TaggedError("Unauthorized")<Record<string, never>> {}

export class Timeout extends Data.TaggedError("Timeout")<Record<string, never>> {}

export class HttpStatus extends Data.TaggedError("HttpStatus")<{
  readonly status: number;
}> {}

export class NotAnImage extends Data.TaggedError("NotAnImage")<Record<string, never>> {}

export class Network extends Data.TaggedError("Network")<{
  readonly reason: string;
}> {}

export type FrameSourceError = Unauthorized | Timeout | HttpStatus | NotAnImage | Network;

export class FrameSource extends Context.Service<
  FrameSource,
  {
    readonly capture: () => Effect.Effect<Frame, FrameSourceError>;
  }
>()("FrameSource") {}
