import { Context, Data, Effect, Layer } from "effect";
import sharp from "sharp";
import {
  boundingBox,
  type PixelBox,
  polygonMask,
  type Zone,
  type ZoneShape,
} from "../core/zones.ts";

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
    readonly reviewJpeg: (input: {
      readonly jpeg: Uint8Array;
      readonly zones: ReadonlyArray<{ readonly zone: Zone; readonly shape: ZoneShape }>;
    }) => Effect.Effect<Uint8Array, ImageDecodeError>;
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
): { readonly width: number; readonly height: number } => {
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

const greyOutside = (pixels: Uint8Array, mask: Uint8Array, channels: number): void => {
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== 0) {
      continue;
    }
    const offset = i * channels;
    for (let channel = 0; channel < channels; channel++) {
      pixels[offset + channel] = MID_GREY;
    }
  }
};

const readSize = (jpeg: Uint8Array) =>
  Effect.tryPromise({
    try: () => sharp(Buffer.from(jpeg)).metadata(),
    catch: mapSharpError,
  }).pipe(
    Effect.flatMap((meta) => {
      if (meta.width === undefined || meta.height === undefined) {
        return Effect.fail(new ImageDecodeError({ reason: "Missing image dimensions" }));
      }
      return Effect.succeed({ width: meta.width, height: meta.height });
    }),
  );

const zoneStroke = (zone: Zone): string => (zone === "guest" ? "#00cc66" : "#3388ff");

const shapeSvg = (shape: ZoneShape, width: number, height: number): string => {
  if (shape._tag === "Rect") {
    const x = shape.x * width;
    const y = shape.y * height;
    const w = shape.w * width;
    const h = shape.h * height;
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke-width="3" />`;
  }
  const points = shape.points.map((point) => `${point.x * width},${point.y * height}`).join(" ");
  return `<polygon points="${points}" fill="none" stroke-width="3" />`;
};

const annotateZones = async (
  jpeg: Uint8Array,
  zones: ReadonlyArray<{ readonly zone: Zone; readonly shape: ZoneShape }>,
): Promise<Buffer> => {
  const image = sharp(Buffer.from(jpeg));
  const meta = await image.metadata();
  if (meta.width === undefined || meta.height === undefined) {
    throw new ImageDecodeError({ reason: "Missing image dimensions" });
  }
  const shapes = zones
    .map(
      (item) =>
        `<g stroke="${zoneStroke(item.zone)}">${shapeSvg(item.shape, meta.width, meta.height)}</g>`,
    )
    .join("");
  const svg = `<svg width="${meta.width}" height="${meta.height}">${shapes}</svg>`;
  return image
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
};

const encodeCrop = async (
  jpeg: Uint8Array,
  shape: ZoneShape,
  box: PixelBox,
  imageWidth: number,
  imageHeight: number,
  scaled: { readonly width: number; readonly height: number },
): Promise<Buffer> => {
  let pipeline = sharp(Buffer.from(jpeg)).extract({
    left: box.left,
    top: box.top,
    width: box.width,
    height: box.height,
  });
  if (shape._tag === "Polygon") {
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    const pixels = new Uint8Array(data);
    greyOutside(pixels, polygonMask(shape, box, imageWidth, imageHeight), info.channels);
    pipeline = sharp(pixels, {
      raw: { width: info.width, height: info.height, channels: info.channels },
    });
  }
  if (scaled.width !== box.width || scaled.height !== box.height) {
    pipeline = pipeline.resize(scaled.width, scaled.height, { fit: "fill" });
  }
  return pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
};

export const ImageOpsLive = Layer.sync(ImageOps, () => ({
  decode: readSize,
  crop: (input) =>
    Effect.gen(function* () {
      const image = yield* readSize(input.jpeg);
      const box = boundingBox(input.shape, image.width, image.height);
      const scaled = scaleToMaxSide(box.width, box.height, input.maxSide);
      const jpeg = yield* Effect.tryPromise({
        try: () => encodeCrop(input.jpeg, input.shape, box, image.width, image.height, scaled),
        catch: mapSharpError,
      });
      const thumbnail = yield* Effect.tryPromise({
        try: () =>
          sharp(jpeg).greyscale().resize(THUMB_SIZE, THUMB_SIZE, { fit: "fill" }).raw().toBuffer(),
        catch: mapSharpError,
      });
      return {
        zone: input.zone,
        jpeg: new Uint8Array(jpeg),
        thumbnail: new Uint8Array(thumbnail),
        width: scaled.width,
        height: scaled.height,
        at: input.at,
      };
    }),
  reviewJpeg: (input) =>
    Effect.tryPromise({
      try: () => annotateZones(input.jpeg, input.zones),
      catch: mapSharpError,
    }).pipe(Effect.map((buffer) => new Uint8Array(buffer))),
}));
