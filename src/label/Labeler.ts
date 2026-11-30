import { Context, Data, type Effect, Schema } from "effect";
import type { Zone } from "../core/zones.js";
import type { ZoneCrop } from "../frames/ImageOps.js";

export const ZoneLabelSchema = Schema.Struct({
  zone: Schema.Literals(["guest", "staff"] as const),
  persons: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  confidence: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  model: Schema.String,
  at: Schema.Number,
});

export type ZoneLabel = Schema.Schema.Type<typeof ZoneLabelSchema>;

export class LabelerHttpError extends Data.TaggedError("LabelerHttpError")<{
  readonly status: number;
}> {}

export class LabelerRateLimited extends Data.TaggedError("LabelerRateLimited")<{
  readonly retryAfterSeconds?: number;
}> {}

export class LabelerTimeout extends Data.TaggedError("LabelerTimeout")<Record<string, never>> {}

export class LabelerBadResponse extends Data.TaggedError("LabelerBadResponse")<{
  readonly reason: string;
}> {}

export type LabelerError =
  | LabelerHttpError
  | LabelerRateLimited
  | LabelerTimeout
  | LabelerBadResponse;

export class Labeler extends Context.Service<
  Labeler,
  {
    readonly label: (
      crops: ReadonlyArray<ZoneCrop>,
    ) => Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError>;
  }
>()("Labeler") {}

export const expectedZones = (crops: ReadonlyArray<ZoneCrop>): ReadonlyArray<Zone> =>
  [...crops.map((crop) => crop.zone)].sort((left, right) => left.localeCompare(right));
