import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import sharp from "sharp";
import { boundingBox, polygonMask, type ZoneShape } from "../../src/core/zones.ts";
import { ImageOps, ImageOpsLive } from "../../src/frames/ImageOps.ts";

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
        expect(crop.at).toBe(1);
        expect(crop.thumbnail).toHaveLength(32 * 32);
        const { data } = yield* Effect.promise(() =>
          sharp(Buffer.from(crop.jpeg)).raw().toBuffer({ resolveWithObject: true }),
        );
        let sum = 0;
        for (const value of data) {
          sum += value;
        }
        expect(sum / data.length).toBeLessThan(30);
        expect(meanThumbnail(crop.thumbnail)).toBeLessThan(30);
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
              '<rect x="16" y="6" width="16" height="10" fill="blue"/>' +
                '<rect x="38" y="36" width="10" height="10" fill="red"/></svg>',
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
        const sample = (col: number, row: number): readonly [number, number, number] => {
          const offset = (row * info.width + col) * channels;
          return [data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0];
        };
        const inside = sample(24, 10);
        const outside = sample(43, 41);
        expect(inside[2]).toBeGreaterThan(200);
        expect(inside[0]).toBeLessThan(40);
        expect(Math.abs(outside[0] - 128)).toBeLessThanOrEqual(8);
        expect(Math.abs(outside[1] - 128)).toBeLessThanOrEqual(8);
        expect(Math.abs(outside[2] - 128)).toBeLessThanOrEqual(8);
      }),
    ),
  );

  it.effect("keeps both ends of a wide crop in the thumbnail", () =>
    runWithOps(
      Effect.gen(function* () {
        const shape: ZoneShape = { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 };
        const ops = yield* ImageOps;
        const white = yield* Effect.promise(() => makeTestJpeg(64, 32, (base) => base));
        const marked = yield* Effect.promise(() =>
          makeTestJpeg(64, 32, (base) =>
            base.replace("</svg>", '<rect x="0" y="0" width="8" height="32" fill="black"/></svg>'),
          ),
        );
        const plain = yield* ops.crop({ jpeg: white, zone: "guest", shape, at: 1, maxSide: 512 });
        const dark = yield* ops.crop({ jpeg: marked, zone: "guest", shape, at: 1, maxSide: 512 });
        expect(dark.thumbnail).toHaveLength(32 * 32);
        expect(meanThumbnail(dark.thumbnail)).toBeLessThan(meanThumbnail(plain.thumbnail) - 10);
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
        expect(crop.width).toBe(512);
        expect(crop.height).toBe(410);
        expect(crop.zone).toBe("staff");
      }),
    ),
  );

  it.effect("returns ImageDecodeError for invalid bytes", () =>
    runWithOps(
      Effect.gen(function* () {
        const ops = yield* ImageOps;
        const err = yield* ops.decode(new Uint8Array([1, 2, 3])).pipe(Effect.flip);
        expect(err._tag).toBe("ImageDecodeError");
        const cropErr = yield* ops
          .crop({
            jpeg: new Uint8Array([1, 2, 3]),
            zone: "guest",
            shape: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
            at: 0,
            maxSide: 512,
          })
          .pipe(Effect.flip);
        expect(cropErr._tag).toBe("ImageDecodeError");
      }),
    ),
  );
});
