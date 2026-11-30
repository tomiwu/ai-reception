import { Context, Data, Effect, Layer } from "effect";
import {
  boundingBox,
  polygonMask,
  type PixelBox,
  type Zone,
  type ZoneShape,
} from "../core/zones.js";

const JPEG_QUALITY = 85;
const THUMB_SIZE = 32;
const MID_GREY = 128;

export type ZoneCrop = {
  readonly zone: Zone;
  readonly jpeg: Uint8Array;
  readonly thumbnail: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly at: number;
};

export class ImageDecodeError extends Data.TaggedError("ImageDecodeError")<{
  readonly reason: string;
}> {}

export class ImageOps extends Context.Service<
  ImageOps,
  {
    readonly decode: (
      jpeg: Uint8Array,
    ) => Effect.Effect<{ readonly width: number; readonly height: number }, ImageDecodeError>;
    readonly crop: (input: {
      readonly jpeg: Uint8Array;
      readonly zone: Zone;
      readonly shape: ZoneShape;
      readonly at: number;
      readonly maxSide: number;
    }) => Effect.Effect<ZoneCrop, ImageDecodeError>;
  }
>()("ImageOps") {}

const mapSharpError = (error: unknown): ImageDecodeError => {
  const reason =
    error instanceof Error && error.message !== "" ? error.message : "Image operation failed";
  return new ImageDecodeError({ reason });
};

const scaleToMaxSide = (
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number } => {
  const longest = Math.max(width, height);
  if (longest <= maxSide) {
    return { width, height };
  }
  const scale = maxSide / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
};

const applyPolygonMask = (
  data: Uint8Array,
  box: PixelBox,
  shape: ZoneShape,
  imageWidth: number,
  imageHeight: number,
  channels: number,
): void => {
  if (shape._tag === "Rect") {
    return;
  }
  const mask = polygonMask(shape, box, imageWidth, imageHeight);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 0) {
      const offset = i * channels;
      for (let c = 0; c < channels; c++) {
        data[offset + c] = MID_GREY;
      }
    }
  }
};

export const ImageOpsLive = Layer.effect(
  ImageOps,
  Effect.gen(function* () {
    const sharpMod = yield* Effect.promise(() => import("sharp"));

    const decode = (jpeg: Uint8Array) =>
      Effect.tryPromise({
        try: async () => {
          const meta = await sharpMod.default(Buffer.from(jpeg)).metadata();
          if (meta.width === undefined || meta.height === undefined) {
            return Promise.reject(new Error("Missing image dimensions"));
          }
          return { width: meta.width, height: meta.height };
        },
        catch: mapSharpError,
      });

    const crop = (input: {
      readonly jpeg: Uint8Array;
      readonly zone: Zone;
      readonly shape: ZoneShape;
      readonly at: number;
      readonly maxSide: number;
    }) =>
      Effect.tryPromise({
        try: async () => {
          const meta = await sharpMod.default(Buffer.from(input.jpeg)).metadata();
          if (meta.width === undefined || meta.height === undefined) {
            return Promise.reject(new Error("Missing image dimensions"));
          }
          const imageWidth = meta.width;
          const imageHeight = meta.height;
          const box = boundingBox(input.shape, imageWidth, imageHeight);

          let pipeline = sharpMod
            .default(Buffer.from(input.jpeg))
            .extract({ left: box.left, top: box.top, width: box.width, height: box.height });

          if (input.shape._tag === "Polygon") {
            const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
            const copy = Uint8Array.from(data);
            applyPolygonMask(copy, box, input.shape, imageWidth, imageHeight, info.channels);
            pipeline = sharpMod.default(Buffer.from(copy), {
              raw: { width: info.width, height: info.height, channels: info.channels },
            });
          }

          const scaled = scaleToMaxSide(box.width, box.height, input.maxSide);
          if (scaled.width !== box.width || scaled.height !== box.height) {
            pipeline = pipeline.resize(scaled.width, scaled.height);
          }

          const cropBuffer = await pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
          const thumbnail = await sharpMod
            .default(cropBuffer)
            .greyscale()
            .resize(THUMB_SIZE, THUMB_SIZE)
            .raw()
            .toBuffer();

          return {
            zone: input.zone,
            jpeg: new Uint8Array(cropBuffer),
            thumbnail: new Uint8Array(thumbnail),
            width: scaled.width,
            height: scaled.height,
            at: input.at,
          };
        },
        catch: mapSharpError,
      });

    return { decode, crop };
  }),
);
