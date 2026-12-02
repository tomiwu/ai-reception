import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LabelStore, makeLabelStore } from "../../src/label/LabelStore.ts";

const settings = (dir: string): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir: dir,
  labelStore: "all",
  labelStoreDays: 30,
  frameStoreDays: 1,
});

describe("LabelStore saveFeedback", () => {
  const explicitLine = (
    alertId: string,
    channel: "bar_app" | "telegram",
    action: "false_alert" | "correct_alert",
    by: string,
    at: number,
  ) => ({
    alertId,
    frameIds: ["1000"],
    action,
    source: "human_explicit" as const,
    channel,
    by,
    at,
  });

  it.effect("bar app and Telegram use the same feedback.jsonl field set", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "feedback-shape-"))),
      (dir) =>
        Effect.gen(function* () {
          const layer = Layer.provideMerge(
            makeLabelStore(),
            Layer.succeed(SettingsConfig, settings(dir)),
          );
          yield* Effect.gen(function* () {
            const store = yield* LabelStore;
            yield* store.saveFeedback(
              explicitLine("visit-10000", "bar_app", "false_alert", "bar", 10_000),
            );
            yield* store.saveFeedback(
              explicitLine("visit-20000", "telegram", "correct_alert", "owner", 20_000),
            );
          }).pipe(Effect.provide(layer));

          const text = yield* Effect.promise(() =>
            readFile(join(dir, "1970-01-01", "feedback.jsonl"), "utf8"),
          );
          const rows = text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(rows).toHaveLength(2);
          for (const row of rows) {
            expect(Object.keys(row).sort()).toEqual(
              ["action", "alertId", "at", "by", "channel", "frameIds", "source"].sort(),
            );
          }
        }),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
    ),
  );

  it.effect("appends one JSON line per feedback record", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "feedback-store-"))),
      (dir) =>
        Effect.gen(function* () {
          const layer = Layer.provideMerge(
            makeLabelStore(),
            Layer.succeed(SettingsConfig, settings(dir)),
          );
          yield* Effect.gen(function* () {
            const store = yield* LabelStore;
            yield* store.saveFeedback({
              alertId: "visit-1000000",
              frameIds: ["999000", "1000000"],
              action: "false_alert",
              source: "human_explicit",
              channel: "bar_app",
              by: "bar-pc",
              at: 1_000_100,
            });
          }).pipe(Effect.provide(layer));

          const text = yield* Effect.promise(() =>
            readFile(join(dir, "1970-01-01", "feedback.jsonl"), "utf8"),
          );
          const row = JSON.parse(text.trim()) as { action: string; frameIds: Array<string> };
          expect(row.action).toBe("false_alert");
          expect(row.frameIds).toEqual(["999000", "1000000"]);
        }),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
    ),
  );

  it.effect("keeps alert frames when feedback references them after frame retention", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "feedback-retain-"))),
      (dir) =>
        Effect.gen(function* () {
          const layer = Layer.provideMerge(
            makeLabelStore(),
            Layer.succeed(SettingsConfig, settings(dir)),
          );
          const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
          yield* Effect.gen(function* () {
            const store = yield* LabelStore;
            yield* store.save({
              frame: { jpeg, at: 1_000 },
              crops: [],
              labels: [
                {
                  zone: "guest",
                  persons: 1,
                  confidence: 0.9,
                  model: "test",
                  at: 1_000,
                  reused: false,
                },
              ],
              gate: { reason: "first" },
              zones: { guest: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 } },
            });
            yield* store.saveFeedback({
              alertId: "visit-10000",
              frameIds: ["1000"],
              action: "outcome",
              source: "human_implicit",
              channel: "service",
              by: "service",
              at: 20_000,
              outcome: "useful",
              staffArrivalSeconds: 30,
              outcomeWeight: 1,
            });
            yield* TestClock.adjust(8 * 24 * 60 * 60 * 1_000);
            yield* store.runRetention();
          }).pipe(Effect.provide(layer));

          const frameStillThere = yield* Effect.promise(async () => {
            try {
              await readFile(join(dir, "1970-01-01", "frames", "1000.jpg"));
              return true;
            } catch {
              return false;
            }
          });
          expect(frameStillThere).toBe(true);
        }),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
    ),
  );
});
