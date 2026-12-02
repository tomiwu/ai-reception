import { Context, Data, type Effect } from "effect";
import type { PersonBox } from "../core/personFilter.ts";

export class PersonDetectorError extends Data.TaggedError("PersonDetectorError")<{
  readonly reason: string;
}> {}

export class PersonDetector extends Context.Service<
  PersonDetector,
  {
    readonly detect: (
      frameJpeg: Uint8Array,
    ) => Effect.Effect<ReadonlyArray<PersonBox>, PersonDetectorError>;
    readonly modelName: string;
  }
>()("PersonDetector") {}
