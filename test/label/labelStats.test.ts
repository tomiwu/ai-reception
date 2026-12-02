import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestConsole } from "effect/testing";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LabelStore, makeLabelStore } from "../../src/label/LabelStore.ts";
import { printLabelStats } from "../../src/label/labelStats.ts";

const settings = (dir: string): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  staffZone: { _tag: "Rect", x: 0.5, y: 0, w: 0.5, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir: dir,
  labelStore: "all",
});

const tinyJpeg = Effect.promise(() =>
  sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 20, b: 20 } },
  })
    .jpeg()
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer)),
);

describe("printLabelStats", () => {
  it.effect("prints zeros when the data folder is missing", () =>
    Effect.gen(function* () {
      yield* printLabelStats;
      const lines = yield* TestConsole.logLines;
      expect(lines.join("\n")).toContain("total_size_bytes 0");
      expect(lines.join("\n")).toContain("llm_calls_24h 0");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestConsole.layer,
          Layer.succeed(
            SettingsConfig,
            settings(join(tmpdir(), `label-stats-missing-${process.pid}`)),
          ),
        ),
      ),
    ),
  );

  it.effect("reports a data path that is not a folder", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "label-stats-file-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const file = join(dir, "not-a-dir");
      yield* Effect.promise(() => writeFile(file, "x"));
      yield* printLabelStats.pipe(Effect.provide(Layer.succeed(SettingsConfig, settings(file))));
      const errors = yield* TestConsole.errorLines;
      expect(errors.join("\n")).toContain("label stats failed");
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("prints frames, crops, label buckets, human verdicts and size", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "label-stats-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const jpeg = yield* tinyJpeg;
      const layer = Layer.provideMerge(
        makeLabelStore(),
        Layer.succeed(SettingsConfig, settings(dir)),
      );
      yield* Effect.gen(function* () {
        const store = yield* LabelStore;
        yield* store.save({
          frame: { jpeg, at: 1_000 },
          crops: [
            {
              zone: "guest",
              jpeg,
              thumbnail: jpeg.slice(0, 8),
              width: 8,
              height: 8,
              at: 1_000,
            },
          ],
          labels: [
            {
              zone: "guest",
              persons: 2,
              confidence: 0.5,
              model: "test",
              at: 1_000,
              reused: true,
            },
          ],
          gate: { reason: "unchanged" },
          zones: { guest: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 } },
        });
        yield* store.saveHuman({
          frameId: "1000",
          zone: "guest",
          verdict: "wrong",
          persons: 1,
          by: "owner",
          source: "human_explicit",
          channel: "telegram",
          at: 2_000,
        });
        const feedback = {
          frameIds: ["1000"],
          source: "human_implicit",
          channel: "service",
          by: "service",
          action: "outcome",
        } as const;
        yield* store.saveFeedback({
          ...feedback,
          alertId: "visit-1000",
          at: 3_000,
          outcome: "useful",
          staffArrivalSeconds: 30,
          outcomeWeight: 1,
        });
        yield* store.saveFeedback({
          ...feedback,
          alertId: "visit-2000",
          at: 4_000,
          outcome: "useful",
          staffArrivalSeconds: 90,
          outcomeWeight: 0.9,
        });
        yield* store.saveFeedback({
          ...feedback,
          alertId: "visit-3000",
          at: 5_000,
          outcome: "missed",
        });
        yield* store.saveFeedback({
          ...feedback,
          alertId: "visit-3000",
          action: "false_alert",
          source: "human_explicit",
          channel: "bar_app",
          by: "bar-pc",
          at: 6_000,
        });
      }).pipe(Effect.provide(layer));

      const lines = yield* Effect.gen(function* () {
        yield* printLabelStats;
        return yield* TestConsole.logLines;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(TestConsole.layer, Layer.succeed(SettingsConfig, settings(dir))),
        ),
      );
      const output = lines.join("\n");
      expect(output).toContain("day 1970-01-01");
      expect(output).toContain("frames 1");
      expect(output).toContain("crops guest 1");
      expect(output).toContain("crops staff 0");
      expect(output).toContain("human correct 0 wrong 1");
      expect(output.split("\n").filter((line) => line.includes("feedback"))).toEqual([
        "  feedback action false_alert count 1",
        "  feedback action outcome count 3",
        "  feedback channel bar_app count 1",
        "  feedback channel service count 3",
        "  feedback outcome missed count 1",
        "  feedback outcome useful count 2",
        "  feedback median_staff_arrival_seconds 60",
      ]);
      expect(output).toContain("label guest:persons=2+:reused=true count 1");
      expect(output).toContain("total_size_bytes");
    }),
  );

  it.effect("counts real LLM calls, skip_empty frames and periodic samples", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "label-stats-filter-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const jpeg = yield* tinyJpeg;
      const frame = (
        at: number,
        label: { readonly reused: boolean; readonly source: "llm" | "person_filter" | "local" },
        filter: { readonly decision: "call_llm" | "skip_empty"; readonly periodicSample: boolean },
      ) => ({
        frame: { jpeg, at },
        crops: [],
        labels: [{ zone: "guest" as const, persons: 0, confidence: 1, model: "m", at, ...label }],
        gate: { reason: "changed" as const },
        zones: { guest: { _tag: "Rect" as const, x: 0, y: 0, w: 1, h: 1 } },
        filter,
      });
      yield* Effect.gen(function* () {
        const store = yield* LabelStore;
        yield* store.save(
          frame(
            1_000,
            { reused: false, source: "llm" },
            { decision: "call_llm", periodicSample: true },
          ),
        );
        yield* store.save(
          frame(
            2_000,
            { reused: false, source: "person_filter" },
            { decision: "skip_empty", periodicSample: false },
          ),
        );
        yield* store.save(
          frame(
            3_000,
            { reused: true, source: "llm" },
            { decision: "call_llm", periodicSample: false },
          ),
        );
        yield* store.save(
          frame(
            4_000,
            { reused: false, source: "local" },
            { decision: "call_llm", periodicSample: false },
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, settings(dir))),
        ),
      );

      const output = yield* Effect.gen(function* () {
        yield* printLabelStats;
        return (yield* TestConsole.logLines).join("\n");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(TestConsole.layer, Layer.succeed(SettingsConfig, settings(dir))),
        ),
      );
      expect(output).toContain("llm_calls_24h 1");
      expect(output).toContain("skip_empty_frames 1");
      expect(output).toContain("periodic_samples 1");
    }),
  );
});

describe("label-stats shadow summary", () => {
  it.effect("prints shadow frames, agreement and GUEST_WAITING recall", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "label-stats-shadow-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const dayDir = join(dir, "2026-12-02");
      const line = {
        frameId: "1",
        at: 1,
        receptionState: "GUEST_WAITING",
        llm: [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false }],
        local: [{ zone: "guest", persons: 1, confidence: 0.8, model: "local" }],
        agree: { guest: true },
        periodicSample: false,
        personFilterSkip: false,
      };
      yield* Effect.promise(async () => {
        await mkdir(dayDir, { recursive: true });
        await writeFile(join(dayDir, "shadow.jsonl"), `${JSON.stringify(line)}\n`);
      });
      const output = yield* Effect.gen(function* () {
        yield* printLabelStats;
        return (yield* TestConsole.logLines).join("\n");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(TestConsole.layer, Layer.succeed(SettingsConfig, settings(dir))),
        ),
      );
      expect(output).toContain(
        "shadow_frames 1 shadow_agreement_rate 1.0000 guest_waiting_guest_recall_1+ 1.0000",
      );
      expect(output).not.toContain("example-gemini-key");
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});

describe("label-stats command", () => {
  it("prints the folder size and exits 0 when the data folder is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "label-stats-cli-"));
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            ["src/label/labelStats.ts"],
            {
              env: {
                PATH: process.env.PATH ?? "",
                AI_RECEPTION_DAHUA_URL: "http://192.0.2.10",
                AI_RECEPTION_DAHUA_USER: "service",
                AI_RECEPTION_DAHUA_PASSWORD: "example-password",
                AI_RECEPTION_TELEGRAM_BOT_TOKEN: "123456:example-token",
                AI_RECEPTION_TELEGRAM_CHAT_ID: "111111111",
                AI_RECEPTION_GUEST_ZONE: "rect:0,0,1,1",
                AI_RECEPTION_GEMINI_API_KEY: "example-gemini-key",
                AI_RECEPTION_DATA_DIR: join(dir, "missing"),
              },
              timeout: 10_000,
            },
            (error, stdout, stderr) => {
              resolve({
                code: error === null ? 0 : Number(error.code ?? 1),
                stdout,
                stderr,
              });
            },
          );
        },
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("total_size_bytes 0");
      expect(result.stderr).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
