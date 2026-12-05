import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { LIVE_EVALUATOR_ID } from "../../src/core/evaluationRecord.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import type { Settings } from "../../src/config/Config.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { LabelerBadResponse, type ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { defaultDecision1Ok, evaluationTestLayers } from "./evaluationTestLayers.ts";
import { asTestStack } from "./gatedLabelerTestLayer.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const baseSettings = (dataDir: string): Settings => ({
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
  evaluationStore: "on",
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

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "shadow-eval-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const pipelineLayer = (
  dir: string,
  labelScript: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerBadResponse>,
  detectorScript: ReadonlyArray<
    | ReadonlyArray<{
        readonly x: number;
        readonly y: number;
        readonly w: number;
        readonly h: number;
        readonly confidence: number;
      }>
    | import("../../src/label/PersonDetector.ts").PersonDetectorError
  >,
  decision1Script = [defaultDecision1Ok()],
) =>
  asTestStack(
    Layer.provideMerge(
      makeGatedLabeler().pipe(
        Layer.provide(evaluationTestLayers(baseSettings(dir), decision1Script)),
      ),
      Layer.mergeAll(
        LabelerTest(labelScript),
        PersonDetectorTest(detectorScript),
        LocalClassifierNoop,
        FaceBlurNoop,
      ),
    ),
  );

describe("shadow evaluation store", () => {
  it.effect("writes a row on an alert candidate and keeps the live flash-lite labels", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const at = 10_000;
        const outcome = yield* labeler.label({
          frameJpeg: tinyJpeg,
          crops: [
            {
              zone: "guest",
              jpeg: tinyJpeg,
              thumbnail: tinyJpeg,
              width: 10,
              height: 10,
              at,
            },
          ],
        });
        assert.strictEqual(outcome.filter?.decision, "call_llm");
        assert.strictEqual(outcome.labels[0]?.persons, 1);
        const text = yield* Effect.promise(() =>
          readFile(join(dir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
        );
        const line = JSON.parse(text.trim());
        assert.strictEqual(line.trigger, "alert_candidate");
        assert.strictEqual(line.liveEvaluator, LIVE_EVALUATOR_ID);
        assert.strictEqual(line.flashLite.status, "ok");
        assert.strictEqual(line.yolox.status, "ok");
      }).pipe(
        Effect.provide(
          pipelineLayer(
            dir,
            [guestLabels(10_000)],
            [[{ x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 }]],
          ),
        ),
      ),
    ),
  );

  it.effect("writes a periodic sample row and survives a failed flash-lite call", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const at = 20_000;
        yield* labeler.label({
          frameJpeg: tinyJpeg,
          crops: [
            {
              zone: "guest",
              jpeg: tinyJpeg,
              thumbnail: tinyJpeg,
              width: 10,
              height: 10,
              at,
            },
          ],
        });
        yield* TestClock.adjust(901_000);
        const failed = yield* labeler
          .label({
            frameJpeg: tinyJpeg,
            crops: [
              {
                zone: "guest",
                jpeg: tinyJpeg,
                thumbnail: tinyJpeg,
                width: 10,
                height: 10,
                at: at + 901_000,
              },
            ],
          })
          .pipe(Effect.flip);
        assert.strictEqual(failed._tag, "LabelerBadResponse");
        const text = yield* Effect.promise(() =>
          readFile(join(dir, utcDayKey(at + 901_000), "evaluation.jsonl"), "utf8"),
        );
        const rows = text
          .trim()
          .split("\n")
          .map((row) => JSON.parse(row) as Record<string, unknown>);
        const line = rows.find((row) => row.frameId === String(at + 901_000));
        if (line === undefined) {
          assert.fail("sample evaluation row missing");
        }
        assert.strictEqual(line.trigger, "periodic_sample");
        assert.strictEqual((line.flashLite as { status: string }).status, "error");
        assert.strictEqual((line.decision1 as { status: string }).status, "ok");
      }).pipe(
        Effect.provide(
          pipelineLayer(
            dir,
            [guestLabels(20_000), new LabelerBadResponse({ reason: "broken" })],
            [[], []],
            [defaultDecision1Ok(), defaultDecision1Ok()],
          ),
        ),
      ),
    ),
  );
});
