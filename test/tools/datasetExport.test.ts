import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import sharp from "sharp";
import type { Settings } from "../../src/config/Config.ts";
import { SettingsConfig } from "../../src/config/Config.ts";
import { parseManifestCsv } from "../../src/core/dataset/manifestCsv.ts";
import type { GatedZoneLabel } from "../../src/label/GatedLabeler.ts";
import { LabelStore, makeLabelStore } from "../../src/label/LabelStore.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import type { LabelStoreSaveInput } from "../../src/label/LabelStore.ts";
import { runDatasetExport } from "../../src/tools/datasetExport.ts";

const baseSettings = (dir: string): Settings => ({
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
  labelStoreDays: 30,
  frameStoreDays: 7,
  dataMaxGb: 20,
  minConfidence: 0.5,
});

const tinyJpeg = () =>
  Effect.promise(() =>
    sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer()
      .then((buffer) => new Uint8Array(buffer)),
  );

const guestLabel = (persons: number, at: number, confidence = 0.9): GatedZoneLabel => ({
  zone: "guest",
  persons,
  confidence,
  model: "test-model",
  at,
  reused: false,
});

const saveInput = (jpeg: Uint8Array, at: number, persons: number): LabelStoreSaveInput => ({
  frame: { jpeg, at },
  crops: [
    {
      zone: "guest",
      jpeg,
      thumbnail: jpeg,
      width: 4,
      height: 4,
      at,
    } satisfies ZoneCrop,
  ],
  labels: [guestLabel(persons, at)],
  gate: { reason: "first" },
  zones: { guest: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 } },
});

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "dataset-export-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

describe("dataset export tool", () => {
  it.effect("writes manifest, summary and crop files for a tiny store", () =>
    withTempDir((dataDir) =>
      Effect.gen(function* () {
        const outDir = join(dataDir, "out");
        const jpeg = yield* tinyJpeg();
        const storeLayer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dataDir)),
        );
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, 600_000, 1));
          yield* store.save(saveInput(jpeg, 1_800_000, 1));
          yield* store.saveHuman({
            frameId: "1800000",
            zone: "guest",
            verdict: "wrong",
            persons: 0,
            by: "owner",
            source: "human_explicit",
            channel: "telegram",
            at: 1_800_100,
          });
        }).pipe(Effect.provide(storeLayer));

        const feedbackDir = join(dataDir, "1970-01-01");
        yield* Effect.promise(() => mkdir(feedbackDir, { recursive: true }));
        yield* Effect.promise(() =>
          writeFeedback(
            join(feedbackDir, "feedback.jsonl"),
            JSON.stringify({
              frameIds: ["1800000"],
              outcome: "useful",
            }),
          ),
        );

        const exportLayer = Layer.succeed(SettingsConfig, baseSettings(dataDir));
        yield* runDatasetExport({
          outDir,
          fromDay: undefined,
          toDay: undefined,
          zones: new Set(["guest"]),
          humanOnly: false,
          includeReused: false,
          includeImplicitTrain: true,
          includeImplicitVal: false,
          seed: 11,
          blockMs: 60_000,
        }).pipe(Effect.provide(exportLayer));

        const manifestText = yield* Effect.promise(() =>
          readFile(join(outDir, "manifest.csv"), "utf8"),
        );
        const manifest = parseManifestCsv(manifestText);
        expect(manifest.length).toBeGreaterThanOrEqual(2);
        const humanRow = manifest.find((row) => row.frameId === "1800000");
        expect(humanRow?.persons).toBe(0);
        expect(humanRow?.labelSource).toBe("human_explicit");
        expect(humanRow?.alertOutcome).toBe("useful");

        const summary = JSON.parse(
          yield* Effect.promise(() => readFile(join(outDir, "summary.json"), "utf8")),
        ) as { total: number };
        expect(summary.total).toBe(manifest.length);

        const cropPath = join(outDir, humanRow?.path ?? "");
        const cropStat = yield* Effect.promise(() => stat(cropPath));
        expect(cropStat.isFile()).toBe(true);
      }),
    ),
  );
});

const writeFeedback = async (path: string, line: string) => {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, `${line}\n`, "utf8");
};
