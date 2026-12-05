import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Logger, Option, Redacted, Ref, Stream } from "effect";
import sharp from "sharp";
import { runFramePipeline } from "../../src/app/framePipeline.ts";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LatestFrame, LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { GatedLabelerLive } from "../../src/label/GatedLabeler.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { LabelerTimeout } from "../../src/label/Labeler.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { LabelStoreLive } from "../../src/label/LabelStore.ts";
import { ShadowStoreLive } from "../../src/label/ShadowStore.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { ReviewNoop } from "../../src/notify/Review.ts";
import { evaluationTestLayers } from "../label/evaluationTestLayers.ts";
import { asTestStack } from "../label/gatedLabelerTestLayer.ts";

const settings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  labelStore: "off",
};

const grayJpeg = (fill: number) =>
  Effect.promise(() =>
    sharp({
      create: { width: 40, height: 30, channels: 3, background: { r: fill, g: fill, b: fill } },
    })
      .jpeg()
      .toBuffer()
      .then((buffer) => new Uint8Array(buffer)),
  );

describe("runFramePipeline", () => {
  it.effect("logs a label failure, goes on with the next frame, and uses the frame time", () =>
    Effect.gen(function* () {
      const logs: Array<unknown> = [];
      const frames = [
        { jpeg: yield* grayJpeg(200), at: 1_000 },
        { jpeg: yield* grayJpeg(60), at: 2_000 },
      ];
      const layers = asTestStack(
        Layer.mergeAll(
          ImageOpsLive,
          LabelStoreLive,
          ShadowStoreLive,
          LocalClassifierNoop,
          ReviewNoop,
          LatestFrameLive,
          Layer.provideMerge(
            GatedLabelerLive.pipe(Layer.provide(evaluationTestLayers(settings))),
            Layer.mergeAll(
              LabelerTest([
                new LabelerTimeout({}),
                [
                  {
                    zone: "guest",
                    persons: 1,
                    confidence: 0.9,
                    model: "test-model",
                    at: 5,
                    promptVersion: "prompt-test-v1",
                  },
                ],
              ]),
              PersonDetectorTest([]),
              LocalClassifierNoop,
              FaceBlurNoop,
            ),
          ),
          ReceptionStateServiceLive({
            occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
            staff: {
              minConfidence: 0.5,
            },
            hasStaffZone: false,
          }),
        ),
      ).pipe(Layer.provideMerge(Layer.succeed(SettingsConfig, settings)));

      const snapshot = yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.fromIterable(frames));
        const latest = yield* Ref.get(yield* LatestFrame);
        const current = yield* (yield* ReceptionStateService).current;
        return { latest, current };
      }).pipe(
        Effect.provide(layers),
        Effect.provide(Logger.layer([Logger.make((options) => logs.push(options.message))])),
      );

      assert.isTrue(
        logs.some((message) =>
          JSON.stringify(message).includes('"event":"label_failed","error":"LabelerTimeout"'),
        ),
      );
      assert.isTrue(snapshot.current.guest);
      assert.deepStrictEqual(
        snapshot.current.lastLabels.map((label) => label.at),
        [2_000],
      );
      assert.strictEqual(
        Option.isSome(snapshot.latest) ? snapshot.latest.value.at : undefined,
        frames[1]?.at,
      );
      assert.strictEqual(
        Option.isSome(snapshot.latest) ? snapshot.latest.value.jpeg : undefined,
        frames[1]?.jpeg,
      );
    }),
  );
});
