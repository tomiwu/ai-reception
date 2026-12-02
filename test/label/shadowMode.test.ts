import { access, mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, Stream } from "effect";
import sharp from "sharp";
import { runFramePipeline } from "../../src/app/framePipeline.ts";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import { LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import { GatedLabelerLive } from "../../src/label/GatedLabeler.ts";
import { LocalClassifierError } from "../../src/label/LocalClassifier.ts";
import { LocalClassifierTest } from "../../src/label/LocalClassifierTest.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { LabelStoreLive } from "../../src/label/LabelStore.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { ShadowStoreLive } from "../../src/label/ShadowStore.ts";
import { ReviewNoop } from "../../src/notify/Review.ts";

const grayJpeg = (fill: number) =>
  Effect.promise(() =>
    sharp({
      create: { width: 40, height: 30, channels: 3, background: { r: fill, g: fill, b: fill } },
    })
      .jpeg()
      .toBuffer()
      .then((buffer) => new Uint8Array(buffer)),
  );

const baseSettings = (dataDir: string, localMode: Settings["localMode"]): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  staffZone: { _tag: "Rect", x: 0, y: 0, w: 0.5, h: 0.5 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  labelStore: "off",
  dataDir,
  localMode,
});

const pipelineLayers = (
  dataDir: string,
  localMode: Settings["localMode"],
  labelScript: Parameters<typeof LabelerTest>[0],
  localScript: Parameters<typeof LocalClassifierTest>[0],
) =>
  Layer.mergeAll(
    ImageOpsLive,
    LabelStoreLive,
    ShadowStoreLive,
    ReviewNoop,
    LatestFrameLive,
    LocalClassifierTest(localScript),
    GatedLabelerLive.pipe(
      Layer.provide(Layer.mergeAll(LabelerTest(labelScript), PersonDetectorTest([]))),
    ),
    ReceptionStateServiceLive({
      occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
      hasStaffZone: true,
    }),
  ).pipe(Layer.provideMerge(Layer.succeed(SettingsConfig, baseSettings(dataDir, localMode))));

describe("shadow mode", () => {
  it.effect("writes shadow.jsonl lines with LLM and local labels in shadow mode", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-")));
      const at = 1_000;
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [
          [
            { zone: "guest", persons: 1, confidence: 0.9, model: "llm", at },
            { zone: "staff", persons: 0, confidence: 0.8, model: "llm", at },
          ],
        ],
        [
          [
            { zone: "guest", persons: 0, confidence: 0.7, model: "local-test", at },
            { zone: "staff", persons: 0, confidence: 0.6, model: "local-test", at },
          ],
        ],
      );
      const jpeg = yield* grayJpeg(120);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(at), "shadow.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim()) as {
          frameId: string;
          agree: { guest: boolean };
          llm: Array<{ zone: string; persons: number }>;
          local: Array<{ zone: string; persons: number }>;
        };
        assert.strictEqual(line.frameId, "1000");
        assert.strictEqual(line.agree.guest, false);
        assert.strictEqual(line.llm.find((label) => label.zone === "guest")?.persons, 1);
        assert.strictEqual(line.local.find((label) => label.zone === "guest")?.persons, 0);
        assert.isFalse(text.includes("example-gemini-key"));
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("uses LLM labels for visit state when local disagrees", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-state-")));
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [
          [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", at: 1_000 }],
          [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", at: 3_000 }],
        ],
        [
          [{ zone: "guest", persons: 0, confidence: 0.7, model: "local-test", at: 1_000 }],
          [{ zone: "guest", persons: 0, confidence: 0.7, model: "local-test", at: 3_000 }],
        ],
      );
      const jpeg = yield* grayJpeg(120);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(
          Stream.fromIterable([
            { jpeg, at: 1_000 },
            { jpeg: yield* grayJpeg(80), at: 3_000 },
          ]),
        );
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("does not write shadow.jsonl when local mode is off", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-off-")));
      const at = 1_000;
      const layers = pipelineLayers(
        dataDir,
        "off",
        [[{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", at }]],
        [[{ zone: "guest", persons: 0, confidence: 0.7, model: "local-test", at }]],
      );
      const jpeg = yield* grayJpeg(100);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const shadowPath = join(dataDir, utcDayKey(at), "shadow.jsonl");
        const missing = yield* Effect.tryPromise({
          try: () => access(shadowPath),
          catch: () => undefined,
        }).pipe(Effect.match({ onSuccess: () => false, onFailure: () => true }));
        assert.isTrue(missing);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("continues the frame loop when the local classifier fails", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-error-")));
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [
          [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", at: 1_000 }],
          [{ zone: "guest", persons: 0, confidence: 0.9, model: "llm", at: 2_000 }],
        ],
        [
          new LocalClassifierError({ reason: "broken" }),
          new LocalClassifierError({ reason: "broken" }),
        ],
      ).pipe(Layer.provide(Logger.layer([Logger.make((options) => void options.message)])));
      const jpeg = yield* grayJpeg(90);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(
          Stream.fromIterable([
            { jpeg, at: 1_000 },
            { jpeg: yield* grayJpeg(40), at: 2_000 },
          ]),
        );
        const current = yield* (yield* ReceptionStateService).current;
        assert.isFalse(current.guest);
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(1_000), "shadow.jsonl"), "utf8"),
        );
        const rows = text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { local?: unknown });
        assert.strictEqual(rows.length, 2);
        assert.isUndefined(rows[0]?.local);
      }).pipe(Effect.provide(layers));
    }),
  );
});
