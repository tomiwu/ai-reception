import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
      expect(output).toContain("label guest:persons=2+:reused=true count 1");
      expect(output).toContain("total_size_bytes");
    }),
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
