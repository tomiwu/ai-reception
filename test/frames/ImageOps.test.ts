import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import sharp from "sharp";
import { boundingBox, polygonMask, type ZoneShape } from "../../src/core/zones.js";
import { ImageOps, ImageOpsLive } from "../../src/frames/ImageOps.js";

const makeTestJpeg = async (
  width: number,
  height: number,
  draw: (svg: string) => string,
): Promise<Uint8Array> => {
  const svg = draw(
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/></svg>`,
  );
  const buffer = await sharp(Buffer.from(svg)).jpeg().toBuffer();
  return new Uint8Array(buffer);
};

const meanThumbnail = (thumb: Uint8Array): number => {
  let sum = 0;
  for (const value of thumb) {
    sum += value;
  }
  return sum / thumb.length;
};

describe("ImageOps", () => {
  const runWithOps = <A, E>(effect: Effect.Effect<A, E, ImageOps>) =>
    effect.pipe(Effect.provide(ImageOpsLive));

  it.effect("decodes a JPEG size", () =>
    runWithOps(
      Effect.gen(function* () {
        const jpeg = yield* Effect.promise(() => makeTestJpeg(100, 80, (base) => base));
        const ops = yield* ImageOps;
        const size = yield* ops.decode(jpeg);
        expect(size.width).toBe(100);
        expect(size.height).toBe(80);
      }),
    ),
  );

  it.effect("crops a rectangle and the thumbnail shows the black square", () =>
    runWithOps(
      Effect.gen(function* () {
        const jpeg = yield* Effect.promise(() =>
          makeTestJpeg(200, 200, (base) => {
            const inner = base.replace(
              "</svg>",
              '<rect x="50" y="50" width="40" height="40" fill="black"/></svg>',
            );
            return inner;
          }),
        );
        const shape: ZoneShape = { _tag: "Rect", x: 0.25, y: 0.25, w: 0.2, h: 0.2 };
        const ops = yield* ImageOps;
        const crop = yield* ops.crop({
          jpeg,
          zone: "guest",
          shape,
          at: 1,
          maxSide: 512,
        });
        expect(crop.zone).toBe("guest");
        expect(crop.width).toBe(40);
        expect(crop.height).toBe(40);
        expect(crop.thumbnail).toHaveLength(32 * 32);
        expect(meanThumbnail(crop.thumbnail)).toBeLessThan(200);
      }),
    ),
  );

  it.effect("masks a polygon with grey outside", () =>
    runWithOps(
      Effect.gen(function* () {
        const jpeg = yield* Effect.promise(() =>
          makeTestJpeg(100, 100, (base) => {
            return base.replace(
              "</svg>",
              '<rect x="70" y="70" width="20" height="20" fill="red"/></svg>',
            );
          }),
        );
        const shape: ZoneShape = {
          _tag: "Polygon",
          points: [
            { x: 0.0, y: 0.0 },
            { x: 0.5, y: 0.0 },
            { x: 0.25, y: 0.5 },
          ],
        };
        const ops = yield* ImageOps;
        const crop = yield* ops.crop({
          jpeg,
          zone: "guest",
          shape,
          at: 2,
          maxSide: 512,
        });
        const { data, info } = yield* Effect.promise(() =>
          sharp(Buffer.from(crop.jpeg)).raw().toBuffer({ resolveWithObject: true }),
        );
        const box = boundingBox(shape, 100, 100);
        const mask = polygonMask(shape, box, 100, 100);
        const channels = info.channels;
        let greyOutside = 0;
        let checked = 0;
        for (let row = 0; row < info.height; row++) {
          for (let col = 0; col < info.width; col++) {
            const maskIndex = row * info.width + col;
            if (mask[maskIndex] !== 0) {
              continue;
            }
            checked++;
            const offset = (row * info.width + col) * channels;
            const r = data[offset] ?? 0;
            const g = data[offset + 1] ?? 0;
            const b = data[offset + 2] ?? 0;
            if (Math.abs(r - 128) <= 8 && Math.abs(g - 128) <= 8 && Math.abs(b - 128) <= 8) {
              greyOutside++;
            }
          }
        }
        expect(checked).toBeGreaterThan(0);
        expect(greyOutside / checked).toBeGreaterThan(0.75);
      }),
    ),
  );

  it.effect("scales down a large crop", () =>
    runWithOps(
      Effect.gen(function* () {
        const jpeg = yield* Effect.promise(() => makeTestJpeg(1000, 800, (base) => base));
        const shape: ZoneShape = { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 };
        const ops = yield* ImageOps;
        const crop = yield* ops.crop({
          jpeg,
          zone: "staff",
          shape,
          at: 3,
          maxSide: 512,
        });
        expect(Math.max(crop.width, crop.height)).toBeLessThanOrEqual(512);
      }),
    ),
  );

  it.effect("returns ImageDecodeError for invalid bytes", () =>
    runWithOps(
      Effect.gen(function* () {
        const ops = yield* ImageOps;
        const err = yield* ops.decode(new Uint8Array([1, 2, 3])).pipe(Effect.flip);
        expect(err._tag).toBe("ImageDecodeError");
      }),
    ),
  );
});
