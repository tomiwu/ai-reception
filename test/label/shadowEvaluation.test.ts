import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LiveOperatorSettingsTest } from "../../src/config/LiveOperatorSettings.ts";
import { type EvaluationRecord, LIVE_EVALUATOR_ID } from "../../src/core/evaluationRecord.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import {
  Decision1LabelerTest,
  Decision1LabelerTestRecorder,
  type Decision1ScriptEntry,
} from "../../src/label/Decision1LabelerTest.ts";
import { EvaluationStoreLive } from "../../src/label/EvaluationStore.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { Decision1Labeler } from "../../src/label/gemini/Decision1Labeler.ts";
import {
  Labeler,
  LabelerBadResponse,
  type LabelerError,
  type ZoneLabel,
} from "../../src/label/Labeler.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import { LlmUsage, LlmUsageLive } from "../../src/label/LlmUsage.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { ShadowEvaluationLive } from "../../src/label/ShadowEvaluation.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const guestBox = { x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 };

const baseSettings = (dataDir: string, overrides: Partial<Settings>): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0.35, y: 0.55, w: 0.45, h: 0.45 },
  staffZone: { _tag: "Rect", x: 0.05, y: 0.15, w: 0.35, h: 0.45 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir,
  personFilter: "on",
  motionGate: "off",
  faceBlur: "off",
  llmSampleSeconds: 900,
  llmMaxCallsPerDay: 500,
  ...overrides,
});

const guestLabels = (at: number): ReadonlyArray<ZoneLabel> => [
  {
    zone: "guest",
    persons: 1,
    confidence: 0.9,
    model: "gemini-3.5-flash-lite",
    at,
    promptVersion: "prompt-test-v1",
  },
];

const decision1Ok: Decision1ScriptEntry = {
  ok: true,
  modelId: "gemini-decision-1",
  questionListVersionId: "qlist-test",
  answers: [{ questionId: "waiting_guest", noul: 0.8, confidence: 0.9 }],
  latencyMs: 12,
  inputTokens: 200,
  costUsdEstimate: 0.00002,
};

// Each call records 1000 tokens, like the Gemini labeler.
const usageLabeler = (script: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerError>) =>
  Layer.effect(
    Labeler,
    Effect.gen(function* () {
      const usage = yield* LlmUsage;
      let position = 0;
      return {
        label: () =>
          Effect.gen(function* () {
            yield* usage.record({ promptTokens: 800, candidateTokens: 200 });
            const entry = script[position++] ?? [];
            return "_tag" in entry ? yield* Effect.fail(entry) : entry;
          }),
      };
    }),
  );

const frameAt = (at: number) => ({
  frameJpeg: tinyJpeg,
  crops: [
    { zone: "guest" as const, jpeg: tinyJpeg, thumbnail: tinyJpeg, width: 10, height: 10, at },
  ],
});

type Options = {
  readonly labels: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerError>;
  readonly boxes?: ReadonlyArray<ReadonlyArray<typeof guestBox>>;
  readonly decision1?: Layer.Layer<Decision1Labeler | Decision1LabelerTestRecorder>;
  readonly settings?: Partial<Settings>;
};

const testLayer = (dir: string, options: Options) => {
  const settingsLayer = Layer.succeed(SettingsConfig, baseSettings(dir, options.settings ?? {}));
  const shared = Layer.mergeAll(
    settingsLayer,
    LlmReplayBudgetLive.pipe(Layer.provide(settingsLayer)),
    LlmUsageLive,
    LiveOperatorSettingsTest,
    PersonDetectorTest(options.boxes ?? [[guestBox]]),
    options.decision1 ?? Decision1LabelerTest([decision1Ok]),
  );
  const shadow = ShadowEvaluationLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        EvaluationStoreLive.pipe(Layer.provide(settingsLayer)),
        settingsLayer,
        LiveOperatorSettingsTest,
        LlmUsageLive,
        PersonDetectorTest(options.boxes ?? [[guestBox]]),
        options.decision1 ?? Decision1LabelerTest([decision1Ok]),
      ),
    ),
  );
  return makeGatedLabeler().pipe(
    Layer.provide(
      Layer.mergeAll(shadow, usageLabeler(options.labels), LocalClassifierNoop, FaceBlurNoop),
    ),
    Layer.provideMerge(shared),
  );
};

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-eval-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const readRows = (dir: string, at: number) =>
  Effect.promise(() =>
    readFile(join(dir, utcDayKey(at), "evaluation.jsonl"), "utf8").then(
      (text) =>
        text
          .trim()
          .split("\n")
          .map((line): EvaluationRecord => JSON.parse(line)),
      () => [],
    ),
  );

const realPause = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));

// The row is written in the background. Thus wait for it with real time.
const waitForRows = (dir: string, at: number, count: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      const rows = yield* readRows(dir, at);
      if (rows.length >= count) {
        return rows;
      }
      yield* realPause;
    }
    return yield* Effect.die(`expected ${count} evaluation rows`);
  });

describe("shadow evaluation log", () => {
  it.effect(
    "writes one row for an alert candidate; the live labels are the Flash-Lite labels",
    () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const labeler = yield* GatedLabeler;
          const outcome = yield* labeler.label(frameAt(10_000));
          assert.strictEqual(outcome.filter?.decision, "call_llm");
          assert.deepStrictEqual(
            outcome.labels.map((label) => [label.source, label.persons]),
            [["llm", 1]],
          );
          const [row] = yield* waitForRows(dir, 10_000, 1);
          assert.strictEqual(row?.frameId, "10000");
          assert.strictEqual(row?.trigger, "alert_candidate");
          assert.strictEqual(row?.liveEvaluator, LIVE_EVALUATOR_ID);
          assert.deepStrictEqual(row?.yolox, {
            status: "ok",
            latencyMs: 0,
            costUsdEstimate: 0,
            modelId: "yolox-nano-onnx",
            guestCount: 1,
            staffCount: 0,
            alertCandidate: true,
          });
          const flashLite = row?.flashLite;
          if (flashLite?.status !== "ok") {
            return yield* Effect.die("Flash-Lite evaluation failed");
          }
          // 1000 tokens at the Flash-Lite estimate price.
          assert.closeTo(flashLite.costUsdEstimate, 0.000075, 1e-12);
          assert.deepStrictEqual(flashLite, {
            status: "ok",
            latencyMs: 0,
            costUsdEstimate: flashLite.costUsdEstimate,
            modelId: "gemini-3.5-flash-lite",
            promptVersionId: "prompt-test-v1",
            zones: [{ zone: "guest", persons: 1, confidence: 0.9 }],
          });
          assert.deepStrictEqual(row?.decision1, {
            status: "ok",
            latencyMs: 12,
            costUsdEstimate: 0.00002,
            modelId: "gemini-decision-1",
            questionListVersionId: "qlist-test",
            answers: [{ questionId: "waiting_guest", noul: 0.8, confidence: 0.9 }],
          });
        }).pipe(Effect.provide(testLayer(dir, { labels: [guestLabels(10_000)] }))),
      ),
  );

  it.effect("writes a periodic sample row when Flash-Lite fails; the live error stays", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        yield* labeler.label(frameAt(20_000));
        yield* TestClock.adjust(901_000);
        const failed = yield* labeler.label(frameAt(921_000)).pipe(Effect.flip);
        assert.strictEqual(failed._tag, "LabelerBadResponse");
        const rows = yield* waitForRows(dir, 921_000, 2);
        const sample = rows.find((row) => row.frameId === "921000");
        assert.strictEqual(sample?.trigger, "periodic_sample");
        assert.strictEqual(sample?.flashLite.status, "error");
        assert.strictEqual(sample?.decision1.status, "ok");
      }).pipe(
        Effect.provide(
          testLayer(dir, {
            labels: [guestLabels(20_000), new LabelerBadResponse({ reason: "broken" })],
            boxes: [[], []],
            decision1: Decision1LabelerTest([decision1Ok, decision1Ok]),
          }),
        ),
      ),
    ),
  );

  it.effect("keeps the row and the live labels when Decision 1 fails", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const outcome = yield* labeler.label(frameAt(30_000));
        assert.strictEqual(outcome.labels[0]?.persons, 1);
        const [row] = yield* waitForRows(dir, 30_000, 1);
        assert.deepStrictEqual(row?.decision1, {
          status: "error",
          costUsdEstimate: 0,
          reason: "http_429",
          latencyMs: 3,
        });
        assert.strictEqual(row?.flashLite.status, "ok");
        assert.strictEqual(row?.yolox.status, "ok");
      }).pipe(
        Effect.provide(
          testLayer(dir, {
            labels: [guestLabels(30_000)],
            decision1: Decision1LabelerTest([{ ok: false, reason: "http_429", latencyMs: 3 }]),
          }),
        ),
      ),
    ),
  );

  it.effect("does not wait for a slow Decision 1 call before the live result", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const outcome = yield* labeler.label(frameAt(40_000));
        assert.strictEqual(outcome.labels[0]?.persons, 1);
      }).pipe(
        Effect.provide(
          testLayer(dir, {
            labels: [guestLabels(40_000)],
            decision1: Layer.succeedContext(
              Context.make(Decision1Labeler, {
                evaluate: () => Effect.never,
                labelBlurredImage: () => Effect.never,
                labelFromFrame: () => Effect.never,
              }).pipe(
                Context.add(Decision1LabelerTestRecorder, {
                  callCount: Effect.succeed(0),
                  frames: Effect.succeed([]),
                }),
              ),
            ),
          }),
        ),
      ),
    ),
  );

  it.effect("does not call Decision 1 when the evaluation log is off", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        yield* labeler.label(frameAt(50_000));
        yield* realPause;
        assert.strictEqual(yield* (yield* Decision1LabelerTestRecorder).callCount, 0);
        assert.deepStrictEqual(yield* readRows(dir, 50_000), []);
      }).pipe(
        Effect.provide(
          testLayer(dir, { labels: [guestLabels(50_000)], settings: { evaluationStore: "off" } }),
        ),
      ),
    ),
  );

  it.effect("does not call Decision 1 for a frame that is not a filter LLM call", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const outcome = yield* labeler.label(frameAt(60_000));
        assert.strictEqual(outcome.filter, undefined);
        yield* realPause;
        assert.strictEqual(yield* (yield* Decision1LabelerTestRecorder).callCount, 0);
        assert.deepStrictEqual(yield* readRows(dir, 60_000), []);
      }).pipe(
        Effect.provide(
          testLayer(dir, { labels: [guestLabels(60_000)], settings: { personFilter: "off" } }),
        ),
      ),
    ),
  );
});
