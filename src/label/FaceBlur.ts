import { Buffer } from "node:buffer";
import { Clock, Context, Data, Effect, Layer } from "effect";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import { blurRegions, toPixelBox } from "../core/faceBlur.ts";
import type { PersonBox } from "../core/personFilter.ts";
import { configuredZones } from "../core/zones.ts";
import { ImageOps, type ZoneCrop } from "../frames/ImageOps.ts";
import { FaceDetector, type FaceDetectorError } from "./FaceDetector.ts";

export class FaceBlurError extends Data.TaggedError("FaceBlurError")<{
  readonly reason: string;
}> {}

export type LlmCropInput = {
  readonly frameJpeg: Uint8Array;
  readonly crops: ReadonlyArray<ZoneCrop>;
  readonly personBoxes: ReadonlyArray<PersonBox> | undefined;
};

export class FaceBlur extends Context.Service<
  FaceBlur,
  {
    readonly llmCrops: (
      input: LlmCropInput,
    ) => Effect.Effect<ReadonlyArray<ZoneCrop>, FaceBlurError>;
  }
>()("FaceBlur") {}

const blurError = (reason: string) => new FaceBlurError({ reason });

const mapSharpError = (error: unknown): FaceBlurError =>
  blurError(error instanceof Error && error.message !== "" ? error.message : "image_blur_failed");

const applyBlurRegions = async (
  jpeg: Uint8Array,
  regions: ReadonlyArray<ReturnType<typeof toPixelBox>>,
): Promise<Uint8Array> => {
  if (regions.length === 0) {
    return jpeg;
  }
  const meta = await sharp(Buffer.from(jpeg)).metadata();
  const width = meta.width;
  const height = meta.height;
  if (width === undefined || height === undefined) {
    throw new Error("Missing image dimensions");
  }
  const overlays = await Promise.all(
    regions.map(async (box) => {
      const left = Math.min(box.left, width - 1);
      const top = Math.min(box.top, height - 1);
      const regionWidth = Math.min(box.width, width - left);
      const regionHeight = Math.min(box.height, height - top);
      const blurred = await sharp(Buffer.from(jpeg))
        .extract({ left, top, width: regionWidth, height: regionHeight })
        .blur(12)
        .toBuffer();
      return { input: blurred, left, top };
    }),
  );
  const out = await sharp(Buffer.from(jpeg)).composite(overlays).jpeg({ quality: 85 }).toBuffer();
  return new Uint8Array(out);
};

export const makeFaceBlur = () =>
  Layer.effect(
    FaceBlur,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const detector = yield* FaceDetector;
      const imageOps = yield* ImageOps;
      const blurOn = settings.faceBlur !== "off";
      const minPersonConfidence = settings.personMinConfidence ?? 0.5;
      const cropMaxSide = settings.cropMaxSide ?? 512;
      const zones = configuredZones(settings);

      const llmCrops = (input: LlmCropInput) =>
        Effect.gen(function* () {
          if (!blurOn) {
            return input.crops;
          }
          if (settings.faceModelPath === undefined) {
            return yield* Effect.fail(blurError("face_model_path_missing"));
          }
          const started = yield* Clock.currentTimeMillis;
          const faces = yield* detector
            .detect(input.frameJpeg)
            .pipe(Effect.mapError((error: FaceDetectorError) => blurError(error.reason)));
          const { width, height } = yield* imageOps
            .decode(input.frameJpeg)
            .pipe(Effect.mapError((error) => blurError(error.reason)));
          const regions = blurRegions(faces, input.personBoxes, minPersonConfidence).map((box) =>
            toPixelBox(box, width, height),
          );
          const blurred = yield* Effect.tryPromise({
            try: () => applyBlurRegions(input.frameJpeg, regions),
            catch: mapSharpError,
          });
          const durationMs = (yield* Clock.currentTimeMillis) - started;
          yield* Effect.logDebug({ event: "face_blur", durationMs, regions: regions.length });
          return yield* Effect.forEach(input.crops, (crop) => {
            const zoneShape = zones.find((entry) => entry.zone === crop.zone);
            if (zoneShape === undefined) {
              return Effect.fail(blurError("zone_shape_missing"));
            }
            return imageOps
              .crop({
                jpeg: blurred,
                zone: crop.zone,
                shape: zoneShape.shape,
                at: crop.at,
                maxSide: cropMaxSide,
              })
              .pipe(Effect.mapError((error) => blurError(error.reason)));
          });
        });

      return { llmCrops };
    }),
  );

export const FaceBlurNoop = Layer.succeed(FaceBlur, {
  llmCrops: (input) => Effect.succeed(input.crops),
});
