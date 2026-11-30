import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import type { GatedZoneLabel } from "../../src/label/GatedLabeler.ts";
import {
  LabelStore,
  LabelStoreWriteError,
  makeLabelStore,
  type LabelStoreFs,
  type LabelStoreSaveInput,
} from "../../src/label/LabelStore.ts";

const baseSettings = (dir: string, overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatId: 111111111,
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  staffZone: { _tag: "Rect", x: 0.5, y: 0, w: 0.5, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir: dir,
  labelStore: "all",
  labelStoreDays: 30,
  frameStoreDays: 7,
  dataMaxGb: 20,
  ...overrides,
});

const tinyJpeg = (fill: number) =>
  Effect.promise(() =>
    sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: fill, g: fill, b: fill } },
    })
      .jpeg()
      .toBuffer()
      .then((buffer) => new Uint8Array(buffer)),
  );

const guestLabel = (reused: boolean): GatedZoneLabel => ({
  zone: "guest",
  persons: 1,
  confidence: 0.9,
  model: "test",
  at: 1_000,
  reused,
});

const staffLabel = (reused: boolean): GatedZoneLabel => ({
  zone: "staff",
  persons: 0,
  confidence: 0.8,
  model: "test",
  at: 1_000,
  reused,
});

const crop = (zone: "guest" | "staff", jpeg: Uint8Array): ZoneCrop => ({
  zone,
  jpeg,
  thumbnail: jpeg.slice(0, 32),
  width: 8,
  height: 8,
  at: 1_000,
});

const saveInput = (
  jpeg: Uint8Array,
  labels: ReadonlyArray<GatedZoneLabel>,
): LabelStoreSaveInput => ({
  frame: { jpeg, at: 1_000 },
  crops: [crop("guest", jpeg), crop("staff", jpeg)],
  labels,
  gate: { reason: "first" },
  zones: {
    guest: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
    staff: { _tag: "Rect", x: 0.5, y: 0, w: 0.5, h: 1 },
  },
});

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "label-store-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const fileMissing = (path: string) =>
  Effect.promise(async () => {
    try {
      await stat(path);
      return false;
    } catch {
      return true;
    }
  });

describe("LabelStore", () => {
  it.effect("with all, writes one frame, one crop per zone and one labels line", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(100);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir)),
        );
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false), staffLabel(false)]));
        }).pipe(Effect.provide(layer));

        const dayDir = join(dir, "1970-01-01");
        const frames = yield* Effect.promise(() => readdir(join(dayDir, "frames")));
        const crops = yield* Effect.promise(() => readdir(join(dayDir, "crops")));
        expect(frames).toEqual(["1000.jpg"]);
        expect(crops.sort()).toEqual(["1000-guest.jpg", "1000-staff.jpg"]);
        const text = yield* Effect.promise(() => readFile(join(dayDir, "labels.jsonl"), "utf8"));
        const lines = text.trim().split("\n");
        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0] ?? "{}") as { labels: Array<{ reused: boolean }> };
        expect(parsed.labels.every((label) => label.reused === false)).toBe(true);
      }),
    ),
  );

  it.effect("labelled mode skips reused-only frames", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(120);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir, { labelStore: "labelled" })),
        );
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(true), staffLabel(true)]));
        }).pipe(Effect.provide(layer));
        const missing = yield* fileMissing(join(dir, "1970-01-01", "frames", "1000.jpg"));
        expect(missing).toBe(true);
      }),
    ),
  );

  it.effect("off mode writes nothing", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(90);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir, { labelStore: "off" })),
        );
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false)]));
        }).pipe(Effect.provide(layer));
        const top = yield* Effect.promise(() => readdir(dir));
        expect(top).toEqual([]);
      }),
    ),
  );

  it.effect("human labels override llm labels with labelSource priority", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(40);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir)),
        );
        const merged = yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false), staffLabel(false)]));
          yield* store.saveHuman({
            frameId: "1000",
            zone: "guest",
            verdict: "wrong",
            persons: 0,
            by: "owner",
            source: "human_implicit",
            channel: "service",
            at: 2_000,
          });
          yield* store.saveHuman({
            frameId: "1000",
            zone: "guest",
            verdict: "wrong",
            persons: 2,
            by: "owner",
            source: "human_explicit",
            channel: "telegram",
            at: 3_000,
          });
          return yield* store.read("1000");
        }).pipe(Effect.provide(layer));

        const guest = merged?.find((label) => label.zone === "guest");
        expect(guest?.labelSource).toBe("human_explicit");
        expect(guest?.persons).toBe(2);
      }),
    ),
  );

  it.effect("write errors are logged and do not fail save", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          const logs: Array<string> = [];
          const failingFs: LabelStoreFs = {
            writeBytes: () => Effect.fail(new LabelStoreWriteError({ reason: "disk full" })),
            appendLine: () => Effect.fail(new LabelStoreWriteError({ reason: "disk full" })),
            readJsonl: () => Effect.succeed([]),
          };
          const layer = Layer.provideMerge(
            makeLabelStore(failingFs),
            Layer.mergeAll(
              Layer.succeed(SettingsConfig, baseSettings(dir)),
              Logger.layer([
                Logger.make((options) => {
                  logs.push(JSON.stringify(options.message));
                }),
              ]),
            ),
          );
          const jpeg = yield* tinyJpeg(70);
          yield* Effect.gen(function* () {
            const store = yield* LabelStore;
            yield* store.save(saveInput(jpeg, [guestLabel(false)]));
          }).pipe(Effect.provide(layer));
          expect(logs.some((line) => line.includes("label_store_write_failed"))).toBe(true);
        }),
      ),
    ),
  );

  it.effect("retention deletes frames before crops when ages differ", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(50);
        const settings = baseSettings(dir, {
          labelStoreDays: 5,
          frameStoreDays: 1,
        });
        const layer = Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, settings));

        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false)]));
        }).pipe(Effect.provide(layer));

        yield* TestClock.adjust(30 * 60 * 60 * 1_000);

        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.runRetention();
        }).pipe(Effect.provide(layer));

        const frameMissing = yield* fileMissing(join(dir, "1970-01-01", "frames", "1000.jpg"));
        const cropMissing = yield* fileMissing(join(dir, "1970-01-01", "crops", "1000-guest.jpg"));
        expect(frameMissing).toBe(true);
        expect(cropMissing).toBe(false);
      }),
    ),
  );

  it.effect("human labels keep frames until label store days", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(55);
        const settings = baseSettings(dir, {
          labelStoreDays: 5,
          frameStoreDays: 1,
        });
        const layer = Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, settings));

        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false)]));
          yield* store.saveHuman({
            frameId: "1000",
            zone: "guest",
            verdict: "correct",
            persons: 1,
            by: "owner",
            source: "human_explicit",
            channel: "telegram",
            at: 1_500,
          });
        }).pipe(Effect.provide(layer));

        yield* TestClock.adjust(30 * 60 * 60 * 1_000);

        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.runRetention();
        }).pipe(Effect.provide(layer));

        const frameMissing = yield* fileMissing(join(dir, "1970-01-01", "frames", "1000.jpg"));
        expect(frameMissing).toBe(false);
      }),
    ),
  );

  it.effect("retention deletes oldest day folders when over size limit", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(10);
        const settings = baseSettings(dir, { dataMaxBytes: 5_000 });
        const layer = Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, settings));

        const oldDay = join(dir, "1969-12-31", "frames");
        yield* Effect.promise(async () => {
          await mkdir(oldDay, { recursive: true });
          await writeFile(join(oldDay, "1.jpg"), Buffer.alloc(4_000, 1));
          await writeFile(
            join(dir, "1969-12-31", "labels.jsonl"),
            `${JSON.stringify({ frameId: "1", at: 1 })}\n`,
          );
        });

        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false)]));
          yield* store.runRetention();
        }).pipe(Effect.provide(layer));

        const entries = yield* Effect.promise(() => readdir(dir));
        expect(entries).not.toContain("1969-12-31");
      }),
    ),
  );
});
