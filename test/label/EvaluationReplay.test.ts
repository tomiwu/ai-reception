import { access, appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber, Layer, Redacted } from "effect";
import { assert } from "vitest";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import {
  type DecisionQuestion,
  decision1QuestionListVersionId,
} from "../../src/core/decision1Questions.ts";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import { EvaluationRatingsStoreLive } from "../../src/label/EvaluationRatingsStore.ts";
import {
  EvaluationReplay,
  makeEvaluationReplay,
  replayVersionLabel,
} from "../../src/label/EvaluationReplay.ts";
import { EvaluationReplayStoreLive } from "../../src/label/EvaluationReplayStore.ts";
import { Decision1ReplayRunner } from "../../src/label/gemini/Decision1ReplayRunner.ts";
import { FlashLiteReplayRunner } from "../../src/label/gemini/FlashLiteReplayRunner.ts";
import { GEMINI_PROMPT_VERSION_ID } from "../../src/label/gemini/GeminiLabeler.ts";
import { makeLabelStore } from "../../src/label/LabelStore.ts";
import {
  LlmReplayBudget,
  LlmReplayBudgetLive,
  LlmReplayBudgetTest,
} from "../../src/label/LlmReplayBudget.ts";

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
  httpPort: 8080,
  labelStore: "all",
});

const sampleRecord = (at: number): EvaluationRecord => ({
  frameId: String(at),
  at,
  trigger: "alert_candidate",
  liveEvaluator: "flash_lite",
  yolox: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "yolox-s",
    guestCount: 1,
    staffCount: 0,
    alertCandidate: true,
  },
  flashLite: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "live-prompt",
    zones: [
      { zone: "guest", persons: 1, confidence: 0.9 },
      { zone: "staff", persons: 0, confidence: 0.9 },
    ],
  },
  decision1: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "decision-1",
    questionListVersionId: "live-q",
    answers: [
      { questionId: "waiting_guest", noul: 0.9, confidence: 0.9 },
      { questionId: "staff_present", noul: 0.1, confidence: 0.9 },
    ],
  },
});

const seed = async (dir: string, at: number) => {
  const record = sampleRecord(at);
  const day = join(dir, utcDayKey(at));
  await mkdir(day, { recursive: true });
  await appendFile(join(day, "evaluation.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
  const frameDir = join(day, "frames");
  await mkdir(frameDir, { recursive: true });
  await writeFile(join(frameDir, `${record.frameId}.jpg`), tinyJpeg);
  await appendFile(
    join(day, "labels.jsonl"),
    `${JSON.stringify({
      frameId: record.frameId,
      at: record.at,
      frame: `frames/${record.frameId}.jpg`,
      crops: { guest: `crops/${record.frameId}-guest.jpg` },
      labels: [
        { zone: "guest", persons: 1, confidence: 0.9, model: "t", reused: false, at: record.at },
      ],
      gate: { reason: "changed" },
      zones: { guest: { _tag: "Rect", x: 0.3, y: 0.5, w: 0.4, h: 0.4 } },
    })}\n`,
    "utf8",
  );
  const ratedAt = at + 1;
  const ratingsDay = join(dir, utcDayKey(ratedAt));
  await mkdir(ratingsDay, { recursive: true });
  await appendFile(
    join(ratingsDay, "evaluation-ratings.jsonl"),
    `${JSON.stringify({
      frameId: record.frameId,
      at: ratedAt,
      truth: { waitingGuest: true, staffPresent: false },
      evaluators: {},
      channel: "telegram",
      by: "operator",
      source: "human_explicit",
    })}\n`,
    "utf8",
  );
};

const replayRunsPath = (dataDir: string) => join(dataDir, "evaluation-replay-runs.jsonl");

const fileExists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const Decision1ReplayRunnerNoop = Layer.succeed(Decision1ReplayRunner, {
  evaluate: () =>
    Effect.succeed({
      status: "error",
      costUsdEstimate: 0,
      reason: "not_used",
    } as const),
});

const Decision1ReplayRunnerOk = Layer.succeed(Decision1ReplayRunner, {
  evaluate: (input) =>
    Effect.succeed({
      status: "ok",
      latencyMs: 5,
      costUsdEstimate: 0.00001,
      modelId: "decision-1",
      questionListVersionId: input.questionListVersionId,
      answers: [
        { questionId: "waiting_guest", noul: 0.9, confidence: 0.9 },
        { questionId: "staff_present", noul: 0.1, confidence: 0.9 },
      ],
    } as const),
});

const FlashLiteReplayRunnerFake = (guestPersons: number) =>
  Layer.succeed(FlashLiteReplayRunner, {
    evaluate: () =>
      Effect.succeed({
        status: "ok",
        latencyMs: 5,
        costUsdEstimate: 0.00001,
        modelId: "gemini-3.5-flash-lite",
        promptVersionId: "replay-prompt",
        zones: [
          { zone: "guest", persons: guestPersons, confidence: 0.8 },
          { zone: "staff", persons: 0, confidence: 0.8 },
        ],
      } as const),
  });

describe("EvaluationReplay", () => {
  it.effect("runs replay on the test set without changing evaluation rows", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "replay-")));
      const at = 1_700_000_000_000;
      yield* Effect.promise(() => seed(dataDir, at));
      const settingsLayer = Layer.succeed(SettingsConfig, baseSettings(dataDir));
      const layer = makeEvaluationReplay().pipe(
        Layer.provide(EvaluationReplayStoreLive),
        Layer.provide(FlashLiteReplayRunnerFake(1)),
        Layer.provide(Decision1ReplayRunnerNoop),
        Layer.provide(LlmReplayBudgetTest()),
        Layer.provide(EvaluationRatingsStoreLive),
        Layer.provide(makeLabelStore()),
        Layer.provide(settingsLayer),
      );
      const before = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) =>
          fs.readFile(join(dataDir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
        ),
      );
      const comparison = yield* Effect.gen(function* () {
        const replaySvc = yield* EvaluationReplay;
        return yield* replaySvc.run({
          evaluator: "flash_lite",
          promptVersionId: GEMINI_PROMPT_VERSION_ID,
        });
      }).pipe(Effect.provide(layer));
      const after = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) =>
          fs.readFile(join(dataDir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
        ),
      );
      assert.strictEqual(before, after);
      expect(comparison.live.metrics.ratedRows).toBe(1);
      expect(comparison.replay.metrics.accuracy).toBe(1);
      const stored = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) => fs.readFile(replayRunsPath(dataDir), "utf8")),
      );
      expect(stored).toContain(`"frameId":"${String(at)}"`);
      expect(stored).toContain('"status":"ok"');
      expect(
        replayVersionLabel({ evaluator: "flash_lite", promptVersionId: GEMINI_PROMPT_VERSION_ID }),
      ).toBe(GEMINI_PROMPT_VERSION_ID);
    }),
  );

  it.effect("does not write a run or change rows when the daily quota is full", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "replay-quota-")));
      const at = 1_700_000_100_000;
      yield* Effect.promise(() => seed(dataDir, at));
      const settingsLayer = Layer.succeed(SettingsConfig, {
        ...baseSettings(dataDir),
        llmMaxCallsPerDay: 1,
      });
      const layer = makeEvaluationReplay().pipe(
        Layer.provide(EvaluationReplayStoreLive),
        Layer.provide(FlashLiteReplayRunnerFake(1)),
        Layer.provide(Decision1ReplayRunnerNoop),
        Layer.provideMerge(LlmReplayBudgetLive),
        Layer.provide(EvaluationRatingsStoreLive),
        Layer.provide(makeLabelStore()),
        Layer.provide(settingsLayer),
      );
      const before = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) =>
          fs.readFile(join(dataDir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
        ),
      );
      const error = yield* Effect.gen(function* () {
        const budget = yield* LlmReplayBudget;
        const now = yield* Clock.currentTimeMillis;
        yield* budget.tryLiveCall("flash_lite", now);
        const replaySvc = yield* EvaluationReplay;
        return yield* replaySvc
          .run({
            evaluator: "flash_lite",
            draftPrompt: "Count only waiting guests in the guest zone.",
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));
      const after = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) =>
          fs.readFile(join(dataDir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
        ),
      );
      expect(error.reason).toContain("daily quota");
      expect(before).toBe(after);
      expect(yield* Effect.promise(() => fileExists(replayRunsPath(dataDir)))).toBe(false);
    }),
  );

  it.effect("stores a partial run when the quota fills after the first frame", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "replay-partial-")));
      const first = 1_700_000_400_000;
      const second = first + 60_000;
      yield* Effect.promise(() => seed(dataDir, first));
      yield* Effect.promise(() => seed(dataDir, second));
      const settingsLayer = Layer.succeed(SettingsConfig, {
        ...baseSettings(dataDir),
        llmMaxCallsPerDay: 1,
      });
      const layer = makeEvaluationReplay().pipe(
        Layer.provide(EvaluationReplayStoreLive),
        Layer.provide(FlashLiteReplayRunnerFake(1)),
        Layer.provide(Decision1ReplayRunnerNoop),
        Layer.provide(LlmReplayBudgetLive),
        Layer.provide(EvaluationRatingsStoreLive),
        Layer.provide(makeLabelStore()),
        Layer.provide(settingsLayer),
      );
      const before = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) =>
          fs.readFile(join(dataDir, utcDayKey(first), "evaluation.jsonl"), "utf8"),
        ),
      );
      const comparison = yield* Effect.gen(function* () {
        const replaySvc = yield* EvaluationReplay;
        return yield* replaySvc.run({
          evaluator: "flash_lite",
          promptVersionId: GEMINI_PROMPT_VERSION_ID,
        });
      }).pipe(Effect.provide(layer));
      const after = yield* Effect.promise(() =>
        import("node:fs/promises").then((fs) =>
          fs.readFile(join(dataDir, utcDayKey(first), "evaluation.jsonl"), "utf8"),
        ),
      );
      expect(comparison.quotaStopped).toContain("daily quota");
      expect(comparison.replay.metrics.ratedRows).toBe(1);
      expect(before).toBe(after);
    }),
  );

  it.effect("does not start while a live call holds the quota", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "replay-live-")));
      const at = 1_700_000_200_000;
      yield* Effect.promise(() => seed(dataDir, at));
      const settingsLayer = Layer.succeed(SettingsConfig, baseSettings(dataDir));
      const layer = makeEvaluationReplay().pipe(
        Layer.provide(EvaluationReplayStoreLive),
        Layer.provide(FlashLiteReplayRunnerFake(1)),
        Layer.provide(Decision1ReplayRunnerNoop),
        Layer.provideMerge(LlmReplayBudgetLive),
        Layer.provide(EvaluationRatingsStoreLive),
        Layer.provide(makeLabelStore()),
        Layer.provide(settingsLayer),
      );
      const error = yield* Effect.gen(function* () {
        const budget = yield* LlmReplayBudget;
        const gate = yield* Deferred.make<void>();
        const fiber = yield* budget
          .withLiveSlot(
            Effect.gen(function* () {
              yield* Deferred.succeed(gate, undefined);
              return yield* Effect.never;
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(gate);
        const replaySvc = yield* EvaluationReplay;
        const failed = yield* replaySvc
          .run({ evaluator: "flash_lite", promptVersionId: GEMINI_PROMPT_VERSION_ID })
          .pipe(Effect.flip);
        yield* Fiber.interrupt(fiber);
        return failed;
      }).pipe(Effect.provide(layer));
      expect(error.reason).toContain("live call");
      expect(yield* Effect.promise(() => fileExists(replayRunsPath(dataDir)))).toBe(false);
    }),
  );

  it.effect("runs a configured Decision 1 list and a draft list without a stored version id", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "replay-d1-")));
      const at = 1_700_000_300_000;
      yield* Effect.promise(() => seed(dataDir, at));
      const custom: ReadonlyArray<DecisionQuestion> = [
        {
          id: "waiting_guest",
          text: "Is one guest waiting at the counter for service?",
          enabled: true,
          role: "alert_gate",
        },
        {
          id: "staff_present",
          text: "Is one staff member at the desk?",
          enabled: true,
          role: "alert_gate",
        },
      ];
      const settingsLayer = Layer.succeed(SettingsConfig, {
        ...baseSettings(dataDir),
        decision1Questions: custom,
      });
      const layer = makeEvaluationReplay().pipe(
        Layer.provide(EvaluationReplayStoreLive),
        Layer.provide(FlashLiteReplayRunnerFake(1)),
        Layer.provide(Decision1ReplayRunnerOk),
        Layer.provide(LlmReplayBudgetTest()),
        Layer.provide(EvaluationRatingsStoreLive),
        Layer.provide(makeLabelStore()),
        Layer.provide(settingsLayer),
      );
      const comparison = yield* Effect.gen(function* () {
        const replaySvc = yield* EvaluationReplay;
        return yield* replaySvc.run({ evaluator: "decision1" });
      }).pipe(Effect.provide(layer));
      expect(comparison.replay.label).toBe(decision1QuestionListVersionId(custom));
      expect(comparison.replay.metrics.accuracy).toBe(1);

      const unknown = yield* Effect.gen(function* () {
        const replaySvc = yield* EvaluationReplay;
        return yield* replaySvc
          .run({ evaluator: "decision1", questionListVersionId: "missing-version" })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));
      expect(unknown.reason).toContain("unknown question list");
    }),
  );
});
