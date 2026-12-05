import { Clock, Context, Data, Effect, Layer } from "effect";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import { blurRegions, type NormalizedBox, toPixelBox } from "../core/faceBlur.ts";
import type { PersonBox } from "../core/personFilter.ts";
import { configuredZones } from "../core/zones.ts";
import { ImageOps, type ZoneCrop } from "../frames/ImageOps.ts";
import { FaceDetector } from "./FaceDetector.ts";

const BLUR_SIGMA = 12;

export class FaceBlurError extends Data.TaggedError("FaceBlurError")<{
  readonly reason: string;
}> {}

export type LlmCropInput = {
  readonly frameJpeg: Uint8Array;
  readonly crops: ReadonlyArray<ZoneCrop>;
  readonly personBoxes: ReadonlyArray<PersonBox> | undefined;
};

export type LlmFrameInput = {
  readonly frameJpeg: Uint8Array;
  readonly personBoxes: ReadonlyArray<PersonBox> | undefined;
};

// Gives the zone crops for the LLM, cut from a copy of the frame with blurred faces.
export class FaceBlur extends Context.Service<
  FaceBlur,
  {
    readonly llmCrops: (
      input: LlmCropInput,
    ) => Effect.Effect<ReadonlyArray<ZoneCrop>, FaceBlurError>;
    readonly llmFrameJpeg: (input: LlmFrameInput) => Effect.Effect<Uint8Array, FaceBlurError>;
  }
>()("FaceBlur") {}

const blurError = (error: { readonly reason: string }) =>
  new FaceBlurError({ reason: error.reason });

const blurFrame = async (
  jpeg: Uint8Array,
  regions: ReadonlyArray<NormalizedBox>,
): Promise<Uint8Array> => {
  if (regions.length === 0) {
    return jpeg;
  }
  const { width, height } = await sharp(jpeg).metadata();
  const boxes = regions.flatMap((region) => toPixelBox(region, width, height) ?? []);
  const overlays = await Promise.all(
    boxes.map(async (box) => ({
      input: await sharp(jpeg).extract(box).blur(BLUR_SIGMA).toBuffer(),
      left: box.left,
      top: box.top,
    })),
  );
  return new Uint8Array(await sharp(jpeg).composite(overlays).jpeg({ quality: 85 }).toBuffer());
};

export const makeFaceBlur = () =>
  Layer.effect(
    FaceBlur,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const detector = yield* FaceDetector;
      const imageOps = yield* ImageOps;
      const minPersonConfidence = settings.personMinConfidence ?? 0.5;
      const cropMaxSide = settings.cropMaxSide ?? 512;
      const zones = configuredZones(settings);

      const recrop = (jpeg: Uint8Array, crop: ZoneCrop) => {
        const zoneShape = zones.find((entry) => entry.zone === crop.zone);
        return zoneShape === undefined
          ? Effect.fail(new FaceBlurError({ reason: "zone_shape_missing" }))
          : imageOps
              .crop({
                jpeg,
                zone: crop.zone,
                shape: zoneShape.shape,
                at: crop.at,
                maxSide: cropMaxSide,
              })
              .pipe(Effect.mapError(blurError));
      };

      const blurFrameJpeg = (input: LlmFrameInput) =>
        Effect.gen(function* () {
          if (settings.faceBlur === "off") {
            return input.frameJpeg;
          }
          const started = yield* Clock.currentTimeMillis;
          const faces = yield* detector.detect(input.frameJpeg).pipe(Effect.mapError(blurError));
          const regions = blurRegions(faces, input.personBoxes ?? [], minPersonConfidence);
          const blurred = yield* Effect.tryPromise({
            try: () => blurFrame(input.frameJpeg, regions),
            catch: (error) =>
              new FaceBlurError({
                reason: error instanceof Error ? error.message : "image_blur_failed",
              }),
          });
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          yield* Effect.logDebug({ event: "face_blur", durationMs, regions: regions.length });
          return blurred;
        });

      const llmCrops = (input: LlmCropInput) =>
        settings.faceBlur === "off"
          ? Effect.succeed(input.crops)
          : Effect.gen(function* () {
              const blurred = yield* blurFrameJpeg({
                frameJpeg: input.frameJpeg,
                personBoxes: input.personBoxes,
              });
              return yield* Effect.forEach(input.crops, (crop) => recrop(blurred, crop));
            });

      return { llmCrops, llmFrameJpeg: blurFrameJpeg };
    }),
  );

export const FaceBlurNoop = Layer.succeed(FaceBlur, {
  llmCrops: (input) => Effect.succeed(input.crops),
  llmFrameJpeg: (input) => Effect.succeed(input.frameJpeg),
});
