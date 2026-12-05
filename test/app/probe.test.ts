import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import sharp from "sharp";
import { runProbe } from "../../src/app/probe.ts";
import { SettingsConfig } from "../../src/config/Config.ts";
import { FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import { FaceBlur } from "../../src/label/FaceBlur.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";
import { LlmUsageLive } from "../../src/label/LlmUsage.ts";

const blurredJpeg = new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]);

// Marks each crop, so the test can see which crops the labeler gets.
const FaceBlurMark = Layer.succeed(FaceBlur, {
  llmCrops: (input) => Effect.succeed(input.crops.map((crop) => ({ ...crop, jpeg: blurredJpeg }))),
  llmFrameJpeg: () => Effect.succeed(blurredJpeg),
});

describe("runProbe", () => {
  it.effect("sends the blurred crops to the labeler", () =>
    Effect.gen(function* () {
      const frameJpeg = yield* Effect.promise(() =>
        sharp({ create: { width: 64, height: 64, channels: 3, background: "#808080" } })
          .jpeg()
          .toBuffer(),
      );
      const outDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "probe-")));
      const result = yield* runProbe({ outDir, label: true }).pipe(
        Effect.provide(FrameSourceTest([{ jpeg: new Uint8Array(frameJpeg), at: 1 }])),
      );
      expect(result?.labels[0]?.zone).toBe("guest");
      const sent = yield* (yield* LabelerTestRecorder).crops;
      expect(sent[0]?.map((crop) => crop.jpeg)).toEqual([blurredJpeg]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ImageOpsLive,
          NodeFileSystem.layer,
          LlmUsageLive,
          FaceBlurMark,
          LabelerTest([[{ zone: "guest", persons: 0, confidence: 0.9, model: "test", at: 1 }]]),
          Layer.succeed(SettingsConfig, {
            dahuaUrl: new URL("http://192.0.2.10/"),
            dahuaUser: "service",
            dahuaPassword: Redacted.make("example-password"),
            telegramBotToken: Redacted.make("123456:example-token"),
            telegramChatIds: [111111111],
            guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
            geminiApiKey: Redacted.make("example-gemini-key"),
          }),
        ),
      ),
    ),
  );
});
