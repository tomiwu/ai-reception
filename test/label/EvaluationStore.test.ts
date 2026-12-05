import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { LIVE_EVALUATOR_ID } from "../../src/core/evaluationRecord.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { EvaluationStore, EvaluationStoreLive } from "../../src/label/EvaluationStore.ts";

const baseSettings = (dataDir: string, overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir,
  evaluationStore: "on",
  evaluationStoreDays: 7,
  evaluationStoreMaxRows: 100,
  ...overrides,
});

const recordAt = (at: number, trigger: "alert_candidate" | "periodic_sample") => ({
  frameId: String(at),
  at,
  trigger,
  liveEvaluator: LIVE_EVALUATOR_ID,
  yolox: {
    status: "ok" as const,
    latencyMs: 3,
    costUsdEstimate: 0,
    modelId: "yolox-s",
    guestCount: trigger === "alert_candidate" ? 1 : 0,
    staffCount: 0,
    alertCandidate: trigger === "alert_candidate",
  },
  flashLite: {
    status: "ok" as const,
    latencyMs: 40,
    costUsdEstimate: 0.0001,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "prompt-test-v1",
    zones: [{ zone: "guest" as const, persons: 1, confidence: 0.9 }],
  },
  decision1: {
    status: "error" as const,
    costUsdEstimate: 0 as const,
    reason: "http_429",
    latencyMs: 2,
  },
});

const DAY_MS = 86_400_000;

const frameIds = (dir: string, at: number) =>
  Effect.promise(() =>
    readFile(join(dir, utcDayKey(at), "evaluation.jsonl"), "utf8").then(
      (text) =>
        text
          .trim()
          .split("\n")
          .map((line): string => JSON.parse(line).frameId),
      () => [],
    ),
  );

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "eval-store-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const storeLayer = (dir: string, overrides: Partial<Settings> = {}) =>
  EvaluationStoreLive.pipe(
    Layer.provide(Layer.succeed(SettingsConfig, baseSettings(dir, overrides))),
  );

describe("EvaluationStore", () => {
  it.effect("appends rows for alert candidates and periodic samples", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const store = yield* EvaluationStore;
        yield* store.append(recordAt(2_000, "alert_candidate"));
        yield* store.append(recordAt(3_000, "periodic_sample"));
        const readRow = (frameId: string, at: number) =>
          Effect.gen(function* () {
            const text = yield* Effect.promise(() =>
              readFile(join(dir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
            );
            const row = text
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Record<string, unknown>)
              .find((entry) => entry.frameId === frameId);
            if (row === undefined) {
              return yield* Effect.die(`evaluation row missing for ${frameId}`);
            }
            return row;
          });
        const alertLine = yield* readRow("2000", 2_000);
        const sampleLine = yield* readRow("3000", 3_000);
        assert.strictEqual(alertLine.trigger, "alert_candidate");
        assert.strictEqual(sampleLine.trigger, "periodic_sample");
        assert.strictEqual(alertLine.liveEvaluator, LIVE_EVALUATOR_ID);
        assert.strictEqual((alertLine.decision1 as { status: string }).status, "error");
      }).pipe(Effect.provide(storeLayer(dir))),
    ),
  );

  it.effect("removes rows older than the retention window", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const oldAt = 1_000;
        const now = oldAt + 8 * 86_400_000;
        const path = join(dir, utcDayKey(oldAt), "evaluation.jsonl");
        yield* Effect.promise(() =>
          mkdir(dirname(path), { recursive: true }).then(() =>
            writeFile(path, `${JSON.stringify(recordAt(oldAt, "alert_candidate"))}\n`, "utf8"),
          ),
        );
        yield* TestClock.setTime(now);
        const store = yield* EvaluationStore;
        yield* store.runRetention();
        const missing = yield* Effect.promise(() =>
          readFile(path, "utf8").then(
            () => false,
            () => true,
          ),
        );
        assert.strictEqual(missing, true);
      }).pipe(Effect.provide(storeLayer(dir, { evaluationStoreDays: 7 }))),
    ),
  );

  it.effect("serializes concurrent appends", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const store = yield* EvaluationStore;
        const at = 5_000;
        yield* Effect.all(
          Array.from({ length: 20 }, (_, index) =>
            store.append({
              ...recordAt(at + index, "periodic_sample"),
              frameId: String(at + index),
            }),
          ),
          { concurrency: "unbounded" },
        );
        const text = yield* Effect.promise(() =>
          readFile(join(dir, utcDayKey(at), "evaluation.jsonl"), "utf8"),
        );
        assert.strictEqual(text.trim().split("\n").length, 20);
      }).pipe(Effect.provide(storeLayer(dir))),
    ),
  );

  it.effect("keeps fresh rows and removes only the old rows of a day", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const store = yield* EvaluationStore;
        yield* store.append(recordAt(1_000, "periodic_sample"));
        yield* store.append(recordAt(DAY_MS - 1_000, "alert_candidate"));
        yield* TestClock.setTime(1_000 + 7 * DAY_MS + 1);
        yield* store.runRetention();
        assert.deepStrictEqual(yield* frameIds(dir, 1_000), [String(DAY_MS - 1_000)]);
      }).pipe(Effect.provide(storeLayer(dir, { evaluationStoreDays: 7 }))),
    ),
  );

  it.effect("keeps only the newest max rows over all days", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const store = yield* EvaluationStore;
        const day1 = [1_000, 2_000, 3_000];
        const day2 = [DAY_MS + 1_000, DAY_MS + 2_000];
        for (const at of [...day1, ...day2]) {
          yield* store.append(recordAt(at, "periodic_sample"));
        }
        yield* TestClock.setTime(DAY_MS + 3_000);
        yield* store.runRetention();
        assert.deepStrictEqual(yield* frameIds(dir, 1_000), ["3000"]);
        assert.deepStrictEqual(yield* frameIds(dir, DAY_MS), day2.map(String));
      }).pipe(Effect.provide(storeLayer(dir, { evaluationStoreMaxRows: 3 }))),
    ),
  );

  it.effect("does not lose appends that run during retention", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const store = yield* EvaluationStore;
        yield* store.append(recordAt(1_000, "periodic_sample"));
        yield* TestClock.setTime(1_000 + 7 * DAY_MS + 1);
        // The same day file as the old row, so a rewrite without the lock can drop them.
        const fresh = Array.from({ length: 20 }, (_, index) => DAY_MS - 100 + index);
        yield* Effect.all(
          [
            store.runRetention(),
            ...fresh.map((at) => store.append(recordAt(at, "periodic_sample"))),
            store.runRetention(),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(yield* frameIds(dir, 1_000), fresh.map(String));
      }).pipe(Effect.provide(storeLayer(dir, { evaluationStoreDays: 7 }))),
    ),
  );
});
