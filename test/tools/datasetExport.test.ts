import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
import {
  type ExportCliOptions,
  parseExportArgs,
  runDatasetExport,
} from "../../src/tools/datasetExport.ts";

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

const exportOptions = (outDir: string): ExportCliOptions => ({
  outDir,
  seed: 11,
  blockMs: 60_000,
  classScheme: "binary",
  selection: {
    zones: new Set(["guest"]),
    fromAt: undefined,
    toAt: undefined,
    humanOnly: false,
    includeReused: false,
    includeImplicitTrain: true,
    includeImplicitVal: false,
  },
});

const saveFrames = (dataDir: string, ats: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const jpeg = yield* tinyJpeg();
    const store = yield* LabelStore;
    for (const at of ats) {
      yield* store.save(saveInput(jpeg, at, 1));
    }
  }).pipe(
    Effect.provide(
      Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, baseSettings(dataDir))),
    ),
  );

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
          writeFile(
            join(feedbackDir, "feedback.jsonl"),
            [
              JSON.stringify({
                alertId: "visit-1800000",
                frameIds: ["1800000"],
                action: "outcome",
                source: "human_implicit",
                channel: "service",
                by: "service",
                at: 1_800_001,
                outcome: "useful",
                staffArrivalSeconds: 180,
                outcomeWeight: 0.6,
              }),
              JSON.stringify({
                alertId: "visit-1800000",
                frameIds: ["1800000"],
                action: "false_alert",
                source: "human_explicit",
                channel: "telegram",
                by: "owner",
                at: 1_800_050,
              }),
            ].join("\n") + "\n",
          ),
        );

        const exportLayer = Layer.succeed(SettingsConfig, baseSettings(dataDir));
        yield* runDatasetExport(exportOptions(outDir)).pipe(Effect.provide(exportLayer));

        const manifestText = yield* Effect.promise(() =>
          readFile(join(outDir, "manifest.csv"), "utf8"),
        );
        const manifest = parseManifestCsv(manifestText);
        expect(manifest.map((row) => row.frameId)).toEqual(["600000", "1800000"]);
        const humanRow = manifest.find((row) => row.frameId === "1800000");
        expect(humanRow?.persons).toBe(0);
        expect(humanRow?.labelSource).toBe("human_explicit");
        expect(humanRow?.falseAlarm).toBe("yes");
        expect(humanRow?.sampleWeight).toBe(3);
        expect(humanRow?.alertOutcome).toBe("useful");
        expect(humanRow?.staffArrivalSeconds).toBe(180);
        expect(humanRow?.outcomeWeight).toBe(0.6);

        const summary = JSON.parse(
          yield* Effect.promise(() => readFile(join(outDir, "summary.json"), "utf8")),
        ) as { total: number; models: Array<string>; byZoneSplitSource: Array<[string, number]> };
        expect(summary.total).toBe(2);
        expect(summary.models).toEqual(["test-model"]);
        expect(summary.byZoneSplitSource.map(([, count]) => count).reduce((a, b) => a + b)).toBe(2);

        const cropPath = join(outDir, humanRow?.path ?? "");
        const cropStat = yield* Effect.promise(() => stat(cropPath));
        expect(cropStat.isFile()).toBe(true);
      }),
    ),
  );

  it.effect("writes count class folders and the manifest class column", () =>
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
          yield* store.save(saveInput(jpeg, 600_000, 0));
          yield* store.save(saveInput(jpeg, 1_200_000, 1));
          yield* store.save(saveInput(jpeg, 1_800_000, 4));
          yield* store.save(saveInput(jpeg, 2_400_000, 2));
          yield* store.saveHuman({
            frameId: "2400000",
            zone: "guest",
            verdict: "wrong",
            persons: 0,
            by: "owner",
            source: "human_explicit",
            channel: "telegram",
            at: 2_400_100,
          });
        }).pipe(Effect.provide(storeLayer));

        const feedbackDir = join(dataDir, "1970-01-01");
        yield* Effect.promise(() => mkdir(feedbackDir, { recursive: true }));
        yield* Effect.promise(() =>
          writeFile(
            join(feedbackDir, "feedback.jsonl"),
            `${JSON.stringify({
              alertId: "visit-2400000",
              frameIds: ["2400000"],
              action: "false_alert",
              source: "human_explicit",
              channel: "telegram",
              by: "owner",
              at: 2_400_100,
            })}\n`,
          ),
        );

        yield* runDatasetExport({ ...exportOptions(outDir), classScheme: "count" }).pipe(
          Effect.provide(Layer.succeed(SettingsConfig, baseSettings(dataDir))),
        );

        const manifestText = yield* Effect.promise(() =>
          readFile(join(outDir, "manifest.csv"), "utf8"),
        );
        const manifest = parseManifestCsv(manifestText);
        const byFrame = new Map(manifest.map((row) => [row.frameId, row]));
        expect(byFrame.get("600000")?.class).toBe("0");
        expect(byFrame.get("1200000")?.class).toBe("1");
        expect(byFrame.get("1800000")?.class).toBe("2+");
        expect(byFrame.get("2400000")).toMatchObject({
          class: "0",
          persons: 0,
          labelSource: "human_explicit",
          llmPersons: 2,
        });
        expect(manifestText).toContain(",2+,");
        for (const row of manifest) {
          expect(row.path).toBe(`guest/${row.split}/${row.class}/${row.frameId}-guest.jpg`);
          const cropStat = yield* Effect.promise(() => stat(join(outDir, row.path)));
          expect(cropStat.isFile()).toBe(true);
        }
      }),
    ),
  );
});

describe("dataset export tool errors", () => {
  it.effect("leaves out a crop whose file is missing from the manifest and the summary", () =>
    withTempDir((dataDir) =>
      Effect.gen(function* () {
        yield* saveFrames(dataDir, [600_000, 1_800_000]);
        yield* Effect.promise(() => rm(join(dataDir, "1970-01-01", "crops", "600000-guest.jpg")));
        const outDir = join(dataDir, "out");
        yield* runDatasetExport(exportOptions(outDir)).pipe(
          Effect.provide(Layer.succeed(SettingsConfig, baseSettings(dataDir))),
        );
        const manifest = parseManifestCsv(
          yield* Effect.promise(() => readFile(join(outDir, "manifest.csv"), "utf8")),
        );
        expect(manifest.map((row) => row.frameId)).toEqual(["1800000"]);
        const summary = JSON.parse(
          yield* Effect.promise(() => readFile(join(outDir, "summary.json"), "utf8")),
        ) as { total: number };
        expect(summary.total).toBe(1);
      }),
    ),
  );

  it.effect("skips a day with a bad human.jsonl and keeps the other days", () =>
    withTempDir((dataDir) =>
      Effect.gen(function* () {
        yield* saveFrames(dataDir, [600_000, 86_400_000 + 600_000]);
        yield* Effect.promise(() =>
          writeFile(join(dataDir, "1970-01-01", "human.jsonl"), "not json\n", "utf8"),
        );
        const outDir = join(dataDir, "out");
        yield* runDatasetExport(exportOptions(outDir)).pipe(
          Effect.provide(Layer.succeed(SettingsConfig, baseSettings(dataDir))),
        );
        const manifest = parseManifestCsv(
          yield* Effect.promise(() => readFile(join(outDir, "manifest.csv"), "utf8")),
        );
        expect(manifest.map((row) => row.frameId)).toEqual(["87000000"]);
      }),
    ),
  );

  it.effect("fails when the out folder is not empty", () =>
    withTempDir((dataDir) =>
      Effect.gen(function* () {
        const outDir = join(dataDir, "out");
        yield* Effect.promise(() => mkdir(outDir, { recursive: true }));
        yield* Effect.promise(() => writeFile(join(outDir, "old.txt"), "old", "utf8"));
        const error = yield* runDatasetExport(exportOptions(outDir)).pipe(
          Effect.provide(Layer.succeed(SettingsConfig, baseSettings(dataDir))),
          Effect.flip,
        );
        expect(error._tag).toBe("LabelStoreWriteError");
        expect(error.reason).toContain("not empty");
      }),
    ),
  );
});

describe("dataset export arguments", () => {
  it("parses all options", () => {
    const options = parseExportArgs([
      "--out",
      "/tmp/out",
      "--from",
      "2026-11-01",
      "--to",
      "2026-11-02",
      "--zones",
      "staff",
      "--human-only",
      "--include-reused",
      "--include-implicit",
      "--seed",
      "7",
      "--block-minutes",
      "5",
    ]);
    expect(options).toEqual({
      outDir: "/tmp/out",
      seed: 7,
      blockMs: 300_000,
      classScheme: "binary",
      selection: {
        zones: new Set(["staff"]),
        fromAt: Date.UTC(2026, 10, 1),
        toAt: Date.UTC(2026, 10, 3) - 1,
        humanOnly: true,
        includeReused: true,
        includeImplicitTrain: true,
        includeImplicitVal: true,
      },
    });
  });

  it("parses count class export", () => {
    const options = parseExportArgs(["--out", "x", "--classes", "0,1,2+"]);
    expect(options).toEqual({
      outDir: "x",
      seed: 42,
      blockMs: 600_000,
      classScheme: "count",
      selection: expect.objectContaining({
        zones: new Set(["guest", "staff"]),
      }),
    });
  });

  it("uses the defaults", () => {
    const options = parseExportArgs(["--out", "x", "--no-include-implicit"]);
    expect(options).toEqual({
      outDir: "x",
      seed: 42,
      blockMs: 600_000,
      classScheme: "binary",
      selection: expect.objectContaining({
        zones: new Set(["guest", "staff"]),
        fromAt: undefined,
        toAt: undefined,
        includeImplicitTrain: false,
        includeImplicitVal: false,
      }),
    });
  });

  it("gives an error text for a missing or bad argument", () => {
    expect(parseExportArgs([])).toBe("missing --out <dir>");
    expect(parseExportArgs(["--out", "x", "--from", "2026-02-30"])).toBe(
      "bad value for --from: 2026-02-30",
    );
    expect(parseExportArgs(["--out", "x", "--block-minutes", "0"])).toBe(
      "bad value for --block-minutes: 0",
    );
    expect(parseExportArgs(["--out", "x", "--seed", "abc", "--zones", "lobby"])).toBe(
      "bad value for --seed: abc\nbad value for --zones: lobby",
    );
    expect(parseExportArgs(["--out", "x", "--classes", "empty,person"])).toBe(
      "bad value for --classes: empty,person",
    );
  });
});
