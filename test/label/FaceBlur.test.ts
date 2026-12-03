import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { blurRegions, expandNormalizedBox } from "../../src/core/faceBlur.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import {
  FaceBlur,
  type FaceBlurError,
  FaceBlurNoop,
  makeFaceBlur,
} from "../../src/label/FaceBlur.ts";
import { FaceDetectorTest } from "../../src/label/FaceDetectorTest.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { type LabelerError, Labeler } from "../../src/label/Labeler.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";

const baseSettings = (overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  faceBlur: "on",
  faceModelPath: "/opt/models/yunet.onnx",
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  ...overrides,
});

const makeFaceJpeg = async (): Promise<Uint8Array> => {
  const svg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#c8c8c8"/>
    <circle cx="100" cy="90" r="35" fill="#ff8844"/>
  </svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).jpeg().toBuffer());
};

const meanRgbInBox = async (
  jpeg: Uint8Array,
  box: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  },
): Promise<number> => {
  const { data, info } = await sharp(Buffer.from(jpeg))
    .extract(box)
    .raw()
    .toBuffer({ resolveWithObject: true });
  let sum = 0;
  for (let index = 0; index < data.length; index++) {
    sum += data[index] ?? 0;
  }
  return sum / (data.length / info.channels);
};

describe("face blur core", () => {
  it("expands a box by twenty percent margin", () => {
    const expanded = expandNormalizedBox({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 });
    expect(expanded.x).toBeCloseTo(0.36, 5);
    expect(expanded.y).toBeCloseTo(0.36, 5);
    expect(expanded.w).toBeCloseTo(0.28, 5);
    expect(expanded.h).toBeCloseTo(0.28, 5);
  });

  it("adds a head fallback when a person has no face", () => {
    const regions = blurRegions([], [{ x: 0.2, y: 0.3, w: 0.15, h: 0.5, confidence: 0.9 }], 0.5);
    expect(regions.length).toBe(1);
    expect(regions[0]?.h).toBeCloseTo(0.28, 5);
  });
});

describe("FaceBlur", () => {
  const faceBlurLayers = (faceBox: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly confidence: number;
  }) =>
    makeFaceBlur().pipe(
      Layer.provide(Layer.mergeAll(ImageOpsLive, FaceDetectorTest([[faceBox]]))),
      Layer.provide(Layer.succeed(SettingsConfig, baseSettings())),
    );

  it.effect(
    "changes pixels in the face region of a fixture image",
    () =>
      Effect.gen(function* () {
        const frameJpeg = yield* Effect.promise(() => makeFaceJpeg());
        const meanFaceBefore = yield* Effect.promise(() =>
          meanRgbInBox(frameJpeg, { left: 70, top: 60, width: 60, height: 60 }),
        );
        const blur = yield* FaceBlur;
        const crops = yield* blur.llmCrops({
          frameJpeg,
          crops: [
            {
              zone: "guest",
              jpeg: frameJpeg,
              thumbnail: new Uint8Array(32 * 32),
              width: 200,
              height: 200,
              at: 1,
            },
          ],
          personBoxes: undefined,
        });
        const outJpeg = crops[0]?.jpeg;
        expect(outJpeg).toBeDefined();
        expect(Buffer.from(outJpeg ?? []).equals(Buffer.from(frameJpeg))).toBe(false);
        const { width, height } = yield* Effect.promise(() =>
          sharp(Buffer.from(outJpeg ?? frameJpeg))
            .metadata()
            .then((meta) => ({
              width: meta.width ?? 1,
              height: meta.height ?? 1,
            })),
        );
        const meanFaceAfter = yield* Effect.promise(() =>
          meanRgbInBox(outJpeg ?? frameJpeg, {
            left: Math.floor(width * 0.35),
            top: Math.floor(height * 0.3),
            width: Math.max(1, Math.floor(width * 0.3)),
            height: Math.max(1, Math.floor(height * 0.3)),
          }),
        );
        expect(Math.abs(meanFaceBefore - meanFaceAfter)).toBeGreaterThan(5);
      }).pipe(
        Effect.provide(faceBlurLayers({ x: 0.325, y: 0.275, w: 0.35, h: 0.35, confidence: 0.99 })),
      ) as Effect.Effect<void, FaceBlurError>,
  );

  const llmBlurLayers = (
    faceBox: {
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly confidence: number;
    },
    script: Parameters<typeof LabelerTest>[0],
  ) =>
    Layer.mergeAll(
      LabelerTest(script),
      makeFaceBlur().pipe(
        Layer.provide(Layer.mergeAll(ImageOpsLive, FaceDetectorTest([[faceBox]]))),
        Layer.provide(Layer.succeed(SettingsConfig, baseSettings())),
      ),
    );

  it.effect(
    "sends blurred zone crops to the LLM labeler",
    () =>
      Effect.gen(function* () {
        const frameJpeg = yield* Effect.promise(() => makeFaceJpeg());
        const thumb = new Uint8Array(32 * 32);
        thumb.fill(40);
        const zoneCrop = {
          zone: "guest" as const,
          jpeg: frameJpeg,
          thumbnail: thumb,
          width: 200,
          height: 200,
          at: 100,
        };
        const blur = yield* FaceBlur;
        const llmCrops = yield* blur.llmCrops({
          frameJpeg,
          crops: [zoneCrop],
          personBoxes: undefined,
        });
        yield* Labeler.pipe(Effect.flatMap((labeler) => labeler.label(llmCrops)));
        const recorder = yield* LabelerTestRecorder;
        const recorded = yield* recorder.crops;
        const sent = recorded[0]?.[0]?.jpeg;
        expect(sent).toBeDefined();
        expect(Buffer.from(sent ?? []).equals(Buffer.from(frameJpeg))).toBe(false);
        expect(Buffer.from(sent ?? []).equals(Buffer.from(zoneCrop.jpeg))).toBe(false);
      }).pipe(
        Effect.provide(
          llmBlurLayers({ x: 0.325, y: 0.275, w: 0.35, h: 0.35, confidence: 0.99 }, [
            [{ zone: "guest", persons: 0, confidence: 0.5, model: "test", at: 100 }],
          ]),
        ),
      ) as Effect.Effect<void, FaceBlurError | LabelerError>,
  );

  it.effect(
    "skips the LLM when face blur fails",
    () =>
      Effect.gen(function* () {
        const frameJpeg = yield* Effect.promise(() => makeFaceJpeg());
        const thumb = new Uint8Array(32 * 32);
        thumb.fill(1);
        const error = yield* GatedLabeler.pipe(
          Effect.flatMap((labeler) =>
            labeler.label({
              frameJpeg,
              crops: [
                {
                  zone: "guest",
                  jpeg: frameJpeg,
                  thumbnail: thumb,
                  width: 200,
                  height: 200,
                  at: 1,
                },
              ],
            }),
          ),
          Effect.flip,
        );
        expect(error._tag).toBe("LabelerBadResponse");
        const recorder = yield* LabelerTestRecorder;
        expect(yield* recorder.callCount).toBe(0);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            makeGatedLabeler(),
            Layer.mergeAll(
              Layer.succeed(
                SettingsConfig,
                baseSettings({ motionThreshold: 255, faceModelPath: undefined }),
              ),
              LabelerTest([[{ zone: "guest", persons: 1, confidence: 0.5, model: "test", at: 1 }]]),
              PersonDetectorTest([]),
              LocalClassifierNoop,
              makeFaceBlur().pipe(
                Layer.provide(
                  Layer.mergeAll(
                    ImageOpsLive,
                    FaceDetectorTest([]),
                    Layer.succeed(
                      SettingsConfig,
                      baseSettings({ motionThreshold: 255, faceModelPath: undefined }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ) as Effect.Effect<void, never>,
  );
});

describe("FaceBlurNoop", () => {
  it.effect("passes crops through unchanged", () =>
    Effect.gen(function* () {
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      const crop = {
        zone: "guest" as const,
        jpeg,
        thumbnail: new Uint8Array(1),
        width: 1,
        height: 1,
        at: 1,
      };
      const blur = yield* FaceBlur;
      const out = yield* blur.llmCrops({ frameJpeg: jpeg, crops: [crop], personBoxes: undefined });
      expect(out[0]?.jpeg).toBe(jpeg);
    }).pipe(Effect.provide(FaceBlurNoop)),
  );
});
