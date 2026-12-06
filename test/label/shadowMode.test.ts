import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, Stream } from "effect";
import { TestClock } from "effect/testing";
import sharp from "sharp";
import { runFramePipeline } from "../../src/app/framePipeline.ts";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import { LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { GatedLabelerLive } from "../../src/label/GatedLabeler.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { LabelStoreLive } from "../../src/label/LabelStore.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import {
  type LocalClassifier,
  LocalClassifierError,
  makeLocalClassifier,
} from "../../src/label/LocalClassifier.ts";
import { LocalClassifierTest } from "../../src/label/LocalClassifierTest.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { ShadowEvaluationNoop } from "../../src/label/ShadowEvaluation.ts";
import { ShadowStoreLive } from "../../src/label/ShadowStore.ts";
import { Review, ReviewNoop } from "../../src/notify/Review.ts";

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
  localLayer: Layer.Layer<LocalClassifier, never, SettingsConfig>,
  patch?: Partial<Settings>,
  reviewLayer: Layer.Layer<Review> = ReviewNoop,
) =>
  Layer.mergeAll(
    ImageOpsLive,
    LabelStoreLive,
    ShadowStoreLive,
    reviewLayer,
    LatestFrameLive,
    localLayer,
    GatedLabelerLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          LabelerTest(labelScript),
          PersonDetectorTest([]),
          FaceBlurNoop,
          ShadowEvaluationNoop,
          LlmReplayBudgetLive.pipe(
            Layer.provide(
              Layer.succeed(SettingsConfig, { ...baseSettings(dataDir, localMode), ...patch }),
            ),
          ),
        ),
      ),
      Layer.provide(localLayer),
    ),
    ReceptionStateServiceLive({
      occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
      staff: {
        minConfidence: 0.5,
      },
      hasStaffZone: true,
    }),
  ).pipe(
    Layer.provideMerge(
      Layer.succeed(SettingsConfig, { ...baseSettings(dataDir, localMode), ...patch }),
    ),
  );

const localScript = (script: Parameters<typeof LocalClassifierTest>[0]) =>
  LocalClassifierTest(script);

const guestLlm = (persons: number, at: number) => ({
  zone: "guest" as const,
  persons,
  confidence: 0.9,
  model: "llm",
  at,
});

const staffLlm = (persons: number, at: number) => ({
  zone: "staff" as const,
  persons,
  confidence: 0.8,
  model: "llm",
  at,
});

const guestLocal = (persons: number, at: number) => ({
  zone: "guest" as const,
  persons,
  confidence: 0.7,
  model: "local-test",
  at,
});

describe("shadow mode", () => {
  it.effect("writes shadow.jsonl lines and keeps the LLM visit state in shadow mode", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-")));
      const at = 1_000;
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[guestLlm(1, at), staffLlm(0, at)]],
        localScript([
          [
            guestLocal(0, at),
            { zone: "staff", persons: 0, confidence: 0.6, model: "local-test", at },
          ],
        ]),
      );
      const jpeg = yield* grayJpeg(120);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(at), "shadow.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim()) as {
          frameId: string;
          agree: { guest: boolean; staff: boolean };
          periodicSample: boolean;
          personFilterSkip: boolean;
          llm: Array<{ zone: string; persons: number; reused: boolean }>;
          local: Array<{ zone: string; persons: number }>;
          chosen?: string;
        };
        assert.strictEqual(line.frameId, "1000");
        assert.isUndefined(line.chosen);
        assert.strictEqual(line.agree.guest, false);
        assert.strictEqual(line.agree.staff, true);
        assert.strictEqual(line.periodicSample, false);
        assert.strictEqual(line.personFilterSkip, false);
        assert.strictEqual(line.llm.find((label) => label.zone === "guest")?.persons, 1);
        assert.strictEqual(line.llm.find((label) => label.zone === "guest")?.reused, false);
        assert.strictEqual(line.local.find((label) => label.zone === "guest")?.persons, 0);
        assert.isFalse(text.includes("example-gemini-key"));
        assert.isFalse(text.includes("example-password"));
        assert.isFalse(text.includes("123456:example-token"));
        assert.isFalse(text.includes("JFIF"));
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("on mode with high local confidence uses local visit state and skips the LLM", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "local-on-high-")));
      const at = 1_000;
      const logs: Array<string> = [];
      const layers = pipelineLayers(
        dataDir,
        "on",
        [[guestLlm(0, at)]],
        localScript([
          [
            { zone: "guest", persons: 1, confidence: 0.95, model: "local-test", at },
            { zone: "staff", persons: 0, confidence: 0.9, model: "local-test", at },
          ],
        ]),
        { labelStore: "all" },
      );
      const jpeg = yield* grayJpeg(120);
      return yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(at), "shadow.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim()) as {
          chosen: string;
          llm: Array<unknown>;
          local: Array<{ zone: string; persons: number }>;
        };
        assert.strictEqual(line.chosen, "local");
        assert.strictEqual(line.llm.length, 0);
        assert.strictEqual(line.local.find((label) => label.zone === "guest")?.persons, 1);
        const stored = JSON.parse(
          yield* Effect.promise(() =>
            readFile(join(dataDir, utcDayKey(at), "labels.jsonl"), "utf8"),
          ),
        ) as { labels: Array<{ source?: string; model: string; zone: string }> };
        assert.strictEqual(stored.labels.find((label) => label.zone === "guest")?.source, "local");
        assert.strictEqual(
          stored.labels.find((label) => label.zone === "guest")?.model,
          "local-test",
        );
        const logged = logs.join("\n");
        assert.isTrue(logged.includes('"event":"local_mode_label"'));
        assert.isTrue(logged.includes('"chosen":"local"'));
        assert.isFalse(logged.includes("JFIF"));
        assert.isFalse(logged.includes("example-gemini-key"));
      }).pipe(
        Effect.provide(layers),
        Effect.provide(
          Logger.layer([Logger.make((options) => logs.push(JSON.stringify(options.message)))]),
        ),
      );
    }),
  );

  it.effect("on mode with low guest confidence calls the LLM and uses LLM visit state", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "local-on-low-")));
      const at = 1_000;
      const layers = pipelineLayers(
        dataDir,
        "on",
        [[guestLlm(1, at), staffLlm(0, at)]],
        localScript([
          [
            { zone: "guest", persons: 0, confidence: 0.5, model: "local-test", at },
            { zone: "staff", persons: 0, confidence: 0.9, model: "local-test", at },
          ],
        ]),
      );
      const jpeg = yield* grayJpeg(120);
      return yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(at), "shadow.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim()) as {
          chosen: string;
          llm: Array<{ zone: string; persons: number }>;
        };
        assert.strictEqual(line.chosen, "llm");
        assert.strictEqual(line.llm.find((label) => label.zone === "guest")?.persons, 1);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("passes disagreeing local labels to review", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "local-on-review-")));
      const at = 1_000;
      const seen: Array<{
        readonly persons: number | undefined;
        readonly localPersons: number | undefined;
      }> = [];
      const reviewLayer = Layer.succeed(Review, {
        consider: (input) =>
          Effect.sync(() => {
            seen.push({
              persons: input.labels.find((label) => label.zone === "guest")?.persons,
              localPersons: input.localLabels?.find((label) => label.zone === "guest")?.persons,
            });
          }),
        registerAlertFrame: () => Effect.void,
        handleCallback: () => Effect.void,
      });
      const layers = pipelineLayers(
        dataDir,
        "on",
        [[guestLlm(1, at), staffLlm(0, at)]],
        localScript([
          [
            { zone: "guest", persons: 0, confidence: 0.4, model: "local-test", at },
            { zone: "staff", persons: 0, confidence: 0.9, model: "local-test", at },
          ],
        ]),
        undefined,
        reviewLayer,
      );
      yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg: yield* grayJpeg(12), at }));
        assert.deepStrictEqual(seen, [{ persons: 1, localPersons: 0 }]);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("on mode falls back to the LLM when the local classifier fails", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "local-on-fallback-")));
      const at = 1_000;
      const layers = pipelineLayers(
        dataDir,
        "on",
        [[guestLlm(1, at)]],
        localScript([new LocalClassifierError({ reason: "broken" })]),
      );
      const jpeg = yield* grayJpeg(120);
      return yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(at), "shadow.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim()) as {
          chosen: string;
          llm: Array<{ zone: string; persons: number }>;
        };
        assert.strictEqual(line.chosen, "llm_fallback");
        assert.strictEqual(line.llm.find((label) => label.zone === "guest")?.persons, 1);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("uses LLM labels for visit state when local disagrees", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-state-")));
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[guestLlm(1, 1_000)], [guestLlm(1, 3_000)]],
        localScript([[guestLocal(0, 1_000)], [guestLocal(0, 3_000)]]),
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
        [[guestLlm(1, at)]],
        localScript([[guestLocal(0, at)]]),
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
      const logs: Array<string> = [];
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[guestLlm(1, 1_000)], [guestLlm(0, 2_000)]],
        localScript([
          new LocalClassifierError({ reason: "broken" }),
          new LocalClassifierError({ reason: "broken" }),
        ]),
      );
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
        const warnings = logs.filter((line) => line.includes("local_classifier_failed"));
        assert.strictEqual(warnings.length, 1);
        assert.isFalse(logs.join("\n").includes("example-gemini-key"));
        assert.isFalse(logs.join("\n").includes("JFIF"));
      }).pipe(
        Effect.provide(layers),
        Effect.provide(
          Logger.layer([Logger.make((options) => logs.push(JSON.stringify(options.message)))]),
        ),
      );
    }),
  );

  it.effect("logs a local error again after one minute", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-warn-")));
      const logs: Array<string> = [];
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[guestLlm(0, 1_000)], [guestLlm(0, 61_000)]],
        localScript([
          new LocalClassifierError({ reason: "broken" }),
          new LocalClassifierError({ reason: "broken" }),
        ]),
      );
      const jpeg = yield* grayJpeg(30);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(
          Stream.fromIterable([
            { jpeg, at: 1_000 },
            { jpeg, at: 61_000 },
          ]).pipe(
            Stream.mapEffect((frame) =>
              frame.at === 1_000
                ? Effect.succeed(frame)
                : TestClock.adjust(60_000).pipe(Effect.as(frame)),
            ),
          ),
        );
        const warnings = logs.filter((line) => line.includes("local_classifier_failed"));
        assert.strictEqual(warnings.length, 2);
      }).pipe(
        Effect.provide(layers),
        Effect.provide(
          Logger.layer([Logger.make((options) => logs.push(JSON.stringify(options.message)))]),
        ),
      );
    }),
  );

  it.effect("logs a missing model dir once and still uses the LLM labels", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-missing-")));
      const logs: Array<string> = [];
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[guestLlm(1, 1_000)], [guestLlm(1, 2_000)]],
        makeLocalClassifier(),
      );
      const jpeg = yield* grayJpeg(70);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(
          Stream.fromIterable([
            { jpeg, at: 1_000 },
            { jpeg: yield* grayJpeg(20), at: 2_000 },
          ]),
        );
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(1_000), "shadow.jsonl"), "utf8"),
        );
        const rows = text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { local?: unknown });
        assert.strictEqual(rows.length, 2);
        assert.isUndefined(rows[0]?.local);
        const skipped = logs.filter((line) => line.includes("local_classifier_skipped"));
        assert.strictEqual(skipped.length, 1);
        assert.isTrue(skipped[0]?.includes("model_dir_missing"));
        assert.isFalse(logs.some((line) => line.includes("local_classifier_failed")));
        assert.isFalse(logs.join("\n").includes("example-password"));
      }).pipe(
        Effect.provide(layers),
        Effect.provide(
          Logger.layer([Logger.make((options) => logs.push(JSON.stringify(options.message)))]),
        ),
      );
    }),
  );

  it.effect("does not treat a missing guest label as zero persons", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-agree-")));
      const at = 1_000;
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[staffLlm(0, at)]],
        localScript([[guestLocal(0, at)]]),
      );
      const jpeg = yield* grayJpeg(15);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(Stream.make({ jpeg, at }));
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(at), "shadow.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim()) as { agree: { guest: boolean; staff?: boolean } };
        assert.strictEqual(line.agree.guest, false);
        assert.strictEqual(line.agree.staff, false);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("records a periodic sample and a person-filter skip", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-filter-")));
      const layers = pipelineLayers(
        dataDir,
        "shadow",
        [[guestLlm(1, 1_000)]],
        localScript([[guestLocal(0, 1_000)], [guestLocal(0, 2_000)]]),
        { personFilter: "on" },
      );
      yield* Effect.gen(function* () {
        yield* runFramePipeline(
          Stream.fromIterable([
            { jpeg: yield* grayJpeg(10), at: 1_000 },
            { jpeg: yield* grayJpeg(200), at: 2_000 },
          ]),
        );
        const text = yield* Effect.promise(() =>
          readFile(join(dataDir, utcDayKey(1_000), "shadow.jsonl"), "utf8"),
        );
        const rows = text
          .trim()
          .split("\n")
          .map(
            (line) => JSON.parse(line) as { periodicSample: boolean; personFilterSkip: boolean },
          );
        assert.strictEqual(rows[0]?.periodicSample, true);
        assert.strictEqual(rows[0]?.personFilterSkip, false);
        assert.strictEqual(rows[1]?.periodicSample, false);
        assert.strictEqual(rows[1]?.personFilterSkip, true);
      }).pipe(Effect.provide(layers));
    }),
  );

  it.effect("logs a shadow write error and keeps the frame loop", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-write-")));
      const file = join(dir, "not-a-dir");
      yield* Effect.promise(() => writeFile(file, "x"));
      const logs: Array<string> = [];
      const layers = pipelineLayers(
        file,
        "shadow",
        [[guestLlm(1, 1_000)], [guestLlm(1, 2_000)]],
        localScript([[guestLocal(0, 1_000)], [guestLocal(0, 2_000)]]),
      );
      const jpeg = yield* grayJpeg(50);
      yield* Effect.gen(function* () {
        yield* runFramePipeline(
          Stream.fromIterable([
            { jpeg, at: 1_000 },
            { jpeg, at: 2_000 },
          ]),
        );
        const current = yield* (yield* ReceptionStateService).current;
        assert.isTrue(current.guest);
        const warnings = logs.filter((line) => line.includes("shadow_store_write_failed"));
        assert.strictEqual(warnings.length, 1);
        assert.isFalse(logs.join("\n").includes("example-gemini-key"));
      }).pipe(
        Effect.provide(layers),
        Effect.provide(
          Logger.layer([Logger.make((options) => logs.push(JSON.stringify(options.message)))]),
        ),
      );
    }),
  );
});
