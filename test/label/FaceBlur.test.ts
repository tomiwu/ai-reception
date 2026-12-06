import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted } from "effect";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { FaceBox } from "../../src/core/faceBlur.ts";
import { ImageOps, ImageOpsLive, type ZoneCrop } from "../../src/frames/ImageOps.ts";
import { FaceBlur, FaceBlurNoop, makeFaceBlur } from "../../src/label/FaceBlur.ts";
import { FaceDetectorError } from "../../src/label/FaceDetector.ts";
import {
  type FaceDetectorScriptEntry,
  FaceDetectorTest,
} from "../../src/label/FaceDetectorTest.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import type { ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { ShadowEvaluationNoop } from "../../src/label/ShadowEvaluation.ts";

const guestZone = { _tag: "Rect", x: 0.25, y: 0.25, w: 0.5, h: 0.5 } as const;

const baseSettings = (overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone,
  geminiApiKey: Redacted.make("example-gemini-key"),
  faceBlur: "on",
  faceModelPath: "/opt/models/yunet.onnx",
  motionThreshold: 255,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  ...overrides,
});

// A generated fixture: a grey frame with one round "face" at (100, 90).
const faceFrame = Effect.promise(async () => {
  const svg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#c8c8c8"/>
    <circle cx="100" cy="90" r="35" fill="#ff8844"/>
  </svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).jpeg().toBuffer());
});

const faceBox: FaceBox = { x: 0.325, y: 0.275, w: 0.35, h: 0.35, confidence: 0.99 };

// Mean absolute difference of the channel values in the face region of two crops.
// In a 200 x 200 frame the guest crop starts at (50, 50). The face is in the crop at (50, 40).
const faceRegionChange = (before: Uint8Array, after: Uint8Array) =>
  Effect.promise(async () => {
    const box = { left: 10, top: 0, width: 80, height: 80 };
    const pixels = (jpeg: Uint8Array) => sharp(jpeg).extract(box).raw().toBuffer();
    const [left, right] = await Promise.all([pixels(before), pixels(after)]);
    return (
      left.reduce((sum, value, index) => sum + Math.abs(value - (right[index] ?? 0)), 0) /
      left.length
    );
  });

// The guest crop of the unblurred frame, as the frame pipeline makes it.
const guestCrop = (frameJpeg: Uint8Array) =>
  Effect.flatMap(ImageOps, (imageOps) =>
    imageOps.crop({ jpeg: frameJpeg, zone: "guest", shape: guestZone, at: 1, maxSide: 512 }),
  );

const faceBlurLayer = (detectorScript: ReadonlyArray<FaceDetectorScriptEntry>, cfg: Settings) =>
  makeFaceBlur().pipe(
    Layer.provide(
      Layer.mergeAll(
        ImageOpsLive,
        FaceDetectorTest(detectorScript),
        Layer.succeed(SettingsConfig, cfg),
      ),
    ),
  );

const guestLabels: ReadonlyArray<ZoneLabel> = [
  { zone: "guest", persons: 1, confidence: 0.9, model: "test", at: 1 },
];

const gatedLayer = (
  detectorScript: ReadonlyArray<FaceDetectorScriptEntry>,
  cfg: Settings = baseSettings(),
) => {
  const config = Layer.succeed(SettingsConfig, cfg);
  return Layer.provideMerge(
    makeGatedLabeler(),
    Layer.mergeAll(
      config,
      LlmReplayBudgetLive.pipe(Layer.provide(config)),
      LabelerTest([guestLabels, guestLabels]),
      PersonDetectorTest([]),
      LocalClassifierNoop,
      faceBlurLayer(detectorScript, cfg),
      ShadowEvaluationNoop,
    ),
  ).pipe(Layer.provideMerge(ImageOpsLive));
};

const labelFrame = (frameJpeg: Uint8Array, crop: ZoneCrop) =>
  Effect.flatMap(GatedLabeler, (labeler) => labeler.label({ frameJpeg, crops: [crop] }));

describe("FaceBlur", () => {
  it.effect("changes the face region of a fixture face image", () =>
    Effect.gen(function* () {
      const frameJpeg = yield* faceFrame;
      const before = yield* guestCrop(frameJpeg);
      const [after] = yield* (yield* FaceBlur).llmCrops({
        frameJpeg,
        crops: [before],
        personBoxes: undefined,
      });
      expect(after?.width).toBe(before.width);
      expect(yield* faceRegionChange(before.jpeg, after?.jpeg ?? before.jpeg)).toBeGreaterThan(5);
    }).pipe(Effect.provide(Layer.merge(faceBlurLayer([[faceBox]], baseSettings()), ImageOpsLive))),
  );

  it.effect("gives a full frame with the face region blurred", () =>
    Effect.gen(function* () {
      const frameJpeg = yield* faceFrame;
      const blurred = yield* (yield* FaceBlur).llmFrameJpeg({
        frameJpeg,
        crops: [],
        personBoxes: undefined,
      });
      const change = yield* Effect.promise(async () => {
        const box = { left: 60, top: 50, width: 80, height: 80 };
        const pixels = (jpeg: Uint8Array) => sharp(jpeg).extract(box).raw().toBuffer();
        const [left, right] = await Promise.all([pixels(frameJpeg), pixels(blurred)]);
        return (
          left.reduce((sum, value, index) => sum + Math.abs(value - (right[index] ?? 0)), 0) /
          left.length
        );
      });
      expect((yield* Effect.promise(() => sharp(blurred).metadata())).width).toBe(200);
      expect(change).toBeGreaterThan(5);
    }).pipe(Effect.provide(faceBlurLayer([[faceBox]], baseSettings()))),
  );

  it.effect("gives the frame unchanged when FACE_BLUR is off", () =>
    Effect.gen(function* () {
      const frameJpeg = yield* faceFrame;
      const out = yield* (yield* FaceBlur).llmFrameJpeg({
        frameJpeg,
        crops: [],
        personBoxes: undefined,
      });
      expect(out).toBe(frameJpeg);
    }).pipe(Effect.provide(faceBlurLayer([[faceBox]], baseSettings({ faceBlur: "off" })))),
  );

  it.effect("gives the crops unchanged when FACE_BLUR is off", () =>
    Effect.gen(function* () {
      const crop = yield* guestCrop(yield* faceFrame);
      const out = yield* (yield* FaceBlur).llmCrops({
        frameJpeg: crop.jpeg,
        crops: [crop],
        personBoxes: undefined,
      });
      expect(out).toEqual([crop]);
    }).pipe(
      Effect.provide(
        Layer.merge(faceBlurLayer([[faceBox]], baseSettings({ faceBlur: "off" })), ImageOpsLive),
      ),
    ),
  );

  it.effect("the LLM client gets the blurred crop", () =>
    Effect.gen(function* () {
      const frameJpeg = yield* faceFrame;
      const crop = yield* guestCrop(frameJpeg);
      yield* labelFrame(frameJpeg, crop);
      const sent = (yield* (yield* LabelerTestRecorder).crops)[0]?.[0];
      expect(sent?.zone).toBe("guest");
      expect(Buffer.from(sent?.jpeg ?? []).equals(Buffer.from(crop.jpeg))).toBe(false);
      expect(yield* faceRegionChange(crop.jpeg, sent?.jpeg ?? crop.jpeg)).toBeGreaterThan(5);
    }).pipe(Effect.provide(gatedLayer([[faceBox]]))),
  );

  it.effect("does not call the LLM and logs face_blur_failed when the face detector fails", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const frameJpeg = yield* faceFrame;
      const crop = yield* guestCrop(frameJpeg);
      const error = yield* labelFrame(frameJpeg, crop).pipe(
        Effect.flip,
        Effect.provide(
          Logger.layer([
            Logger.make<unknown, void>((options) => {
              if (options.logLevel === "Warn") {
                warnings.push(JSON.stringify(options.message));
              }
            }),
          ]),
        ),
      );
      expect(error._tag).toBe("LabelerBadResponse");
      expect(yield* (yield* LabelerTestRecorder).callCount).toBe(0);
      expect(warnings.some((line) => line.includes("face_blur_failed"))).toBe(true);
      expect(warnings.some((line) => line.includes("onnx_inference_failed"))).toBe(true);
    }).pipe(
      Effect.provide(gatedLayer([new FaceDetectorError({ reason: "onnx_inference_failed" })])),
    ),
  );

  it.effect("does not use the LLM rate limit when face blur fails", () =>
    Effect.gen(function* () {
      const frameJpeg = yield* faceFrame;
      const crop = yield* guestCrop(frameJpeg);
      yield* labelFrame(frameJpeg, crop).pipe(Effect.flip);
      const outcome = yield* labelFrame(frameJpeg, crop);
      expect(outcome.labels[0]?.source).toBe("llm");
      expect(yield* (yield* LabelerTestRecorder).callCount).toBe(1);
    }).pipe(
      Effect.provide(
        gatedLayer(
          [new FaceDetectorError({ reason: "onnx_inference_failed" }), []],
          baseSettings({ llmMaxCallsPerMinute: 1 }),
        ),
      ),
    ),
  );
});

describe("FaceBlurNoop", () => {
  it.effect("gives the crops unchanged", () =>
    Effect.gen(function* () {
      const crop = yield* guestCrop(yield* faceFrame);
      const out = yield* (yield* FaceBlur).llmCrops({
        frameJpeg: crop.jpeg,
        crops: [crop],
        personBoxes: undefined,
      });
      expect(out).toEqual([crop]);
    }).pipe(Effect.provide(Layer.merge(FaceBlurNoop, ImageOpsLive))),
  );
});
