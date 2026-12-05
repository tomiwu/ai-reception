import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Logger, Redacted } from "effect";
import { TestClock } from "effect/testing";
import sharp from "sharp";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import type { GatedZoneLabel } from "../../src/label/GatedLabeler.ts";
import {
  LabelStore,
  type LabelStoreFs,
  type LabelStoreSaveInput,
  LabelStoreWriteError,
  labelStoreFs,
  makeLabelStore,
} from "../../src/label/LabelStore.ts";

const baseSettings = (dir: string, overrides: Partial<Settings> = {}): Settings => ({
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

const crop = (zone: "guest" | "staff", jpeg: Uint8Array, at = 1_000): ZoneCrop => ({
  zone,
  jpeg,
  thumbnail: jpeg.slice(0, 32),
  width: 8,
  height: 8,
  at,
});

const saveInput = (
  jpeg: Uint8Array,
  labels: ReadonlyArray<GatedZoneLabel>,
  at = 1_000,
): LabelStoreSaveInput => ({
  frame: { jpeg, at },
  crops: [crop("guest", jpeg, at), crop("staff", jpeg, at)],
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
          yield* store.save(
            saveInput(jpeg, [
              { ...guestLabel(false), promptVersion: "prompt-v1" },
              staffLabel(false),
            ]),
          );
        }).pipe(Effect.provide(layer));

        const dayDir = join(dir, "1970-01-01");
        const frames = yield* Effect.promise(() => readdir(join(dayDir, "frames")));
        const crops = yield* Effect.promise(() => readdir(join(dayDir, "crops")));
        expect(frames).toEqual(["1000.jpg"]);
        expect(crops.sort()).toEqual(["1000-guest.jpg", "1000-staff.jpg"]);
        const storedFrame = yield* Effect.promise(() =>
          readFile(join(dayDir, "frames", "1000.jpg")),
        );
        expect(new Uint8Array(storedFrame)).toEqual(jpeg);
        const text = yield* Effect.promise(() => readFile(join(dayDir, "labels.jsonl"), "utf8"));
        const lines = text.trim().split("\n");
        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0] ?? "{}") as {
          frameId: string;
          at: number;
          frame: string;
          crops: { guest: string; staff: string };
          labels: Array<{ zone: string; reused: boolean; persons: number; promptVersion?: string }>;
          gate: { reason: string };
          zones: { guest: { _tag: string }; staff: { _tag: string } };
        };
        expect(parsed.frameId).toBe("1000");
        expect(parsed.at).toBe(1_000);
        expect(parsed.frame).toBe("frames/1000.jpg");
        expect(parsed.crops).toEqual({
          guest: "crops/1000-guest.jpg",
          staff: "crops/1000-staff.jpg",
        });
        expect(parsed.gate).toEqual({ reason: "first" });
        expect(parsed.zones.guest._tag).toBe("Rect");
        expect(parsed.zones.staff._tag).toBe("Rect");
        expect(parsed.labels.map((label) => label.reused)).toEqual([false, false]);
        expect(parsed.labels[0]?.promptVersion).toBe("prompt-v1");
        expect(parsed.labels[1]).not.toHaveProperty("promptVersion");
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

  it.effect("stores person-filter labels without treating them as llm", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(50);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir)),
        );
        const merged = yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save({
            ...saveInput(jpeg, [
              {
                zone: "guest",
                persons: 0,
                confidence: 1,
                model: "yolox-nano-onnx",
                at: 1_000,
                reused: false,
                source: "person_filter",
              },
            ]),
            filter: { decision: "skip_empty", periodicSample: false },
          });
          return yield* store.read("1000");
        }).pipe(Effect.provide(layer));
        expect(merged?.[0]?.labelSource).toBe("person_filter");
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
        const staff = merged?.find((label) => label.zone === "staff");
        expect(guest?.labelSource).toBe("human_explicit");
        expect(guest?.persons).toBe(2);
        expect(staff?.labelSource).toBe("llm");
        expect(staff?.persons).toBe(0);
      }),
    ),
  );

  it.effect("write errors are logged and do not fail save", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          const logs: Array<string> = [];
          const failingFs: LabelStoreFs = {
            ...labelStoreFs,
            writeBytes: () => Effect.fail(new LabelStoreWriteError({ reason: "disk full" })),
            appendLine: () => Effect.fail(new LabelStoreWriteError({ reason: "disk full" })),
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
        const text = yield* Effect.promise(() =>
          readFile(join(dir, "1970-01-01", "labels.jsonl"), "utf8"),
        );
        expect(frameMissing).toBe(true);
        expect(cropMissing).toBe(false);
        expect(text).toContain('"frameId":"1000"');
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

  it.effect("marks reused labels in the JSON line", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(30);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir)),
        );
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(true), staffLabel(false)]));
        }).pipe(Effect.provide(layer));
        const text = yield* Effect.promise(() =>
          readFile(join(dir, "1970-01-01", "labels.jsonl"), "utf8"),
        );
        const parsed = JSON.parse(text.trim()) as {
          labels: Array<{ zone: string; reused: boolean }>;
        };
        expect(parsed.labels).toEqual([
          expect.objectContaining({ zone: "guest", reused: true }),
          expect.objectContaining({ zone: "staff", reused: false }),
        ]);
      }),
    ),
  );

  it.effect("labelled mode keeps a frame that has a real LLM call", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(80);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir, { labelStore: "labelled" })),
        );
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false), staffLabel(true)]));
        }).pipe(Effect.provide(layer));
        const frames = yield* Effect.promise(() => readdir(join(dir, "1970-01-01", "frames")));
        expect(frames).toEqual(["1000.jpg"]);
      }),
    ),
  );

  it.effect("list returns the merged labels and rejects a day path outside the store", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(40);
        const layer = Layer.provideMerge(
          makeLabelStore(),
          Layer.succeed(SettingsConfig, baseSettings(dir)),
        );
        const listed = yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false)]));
          yield* store.saveHuman({
            frameId: "1000",
            zone: "guest",
            verdict: "wrong",
            persons: 3,
            by: "owner",
            source: "human_explicit",
            channel: "dashboard",
            at: 2_000,
          });
          const outside = yield* store.list("../1970-01-01");
          const day = yield* store.list("1970-01-01");
          return { outside, day };
        }).pipe(Effect.provide(layer));
        expect(listed.outside).toEqual([]);
        expect(listed.day).toHaveLength(1);
        expect(listed.day[0]?.zones.find((label) => label.zone === "guest")?.persons).toBe(3);
        expect(listed.day[0]?.zones.find((label) => label.zone === "guest")?.labelSource).toBe(
          "human_explicit",
        );
      }),
    ),
  );

  it.effect("logs a write error once per minute", () =>
    Effect.scoped(
      withTempDir((dir) =>
        Effect.gen(function* () {
          const logs: Array<string> = [];
          const failingFs: LabelStoreFs = {
            ...labelStoreFs,
            writeBytes: () => Effect.fail(new LabelStoreWriteError({ reason: "disk full" })),
            appendLine: () => Effect.fail(new LabelStoreWriteError({ reason: "disk full" })),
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
            yield* store.save(saveInput(jpeg, [guestLabel(false)], 2_000));
            yield* TestClock.adjust(60_000);
            yield* store.save(saveInput(jpeg, [guestLabel(false)], 3_000));
          }).pipe(Effect.provide(layer));
          const warnings = logs.filter((line) => line.includes("label_store_write_failed"));
          expect(warnings).toHaveLength(2);
        }),
      ),
    ),
  );

  it.effect("retention deletes crops, labels and human labels after label store days", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(50);
        const settings = baseSettings(dir, { labelStoreDays: 2, frameStoreDays: 1 });
        const layer = Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, settings));
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false), staffLabel(false)]));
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

        yield* TestClock.adjust(3 * 24 * 60 * 60 * 1_000);
        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.runRetention();
        }).pipe(Effect.provide(layer));

        const dayDir = join(dir, "1970-01-01");
        expect(yield* fileMissing(join(dayDir, "frames", "1000.jpg"))).toBe(true);
        expect(yield* fileMissing(join(dayDir, "crops", "1000-guest.jpg"))).toBe(true);
        expect(yield* fileMissing(join(dayDir, "crops", "1000-staff.jpg"))).toBe(true);
        expect(yield* fileMissing(join(dayDir, "labels.jsonl"))).toBe(true);
        expect(yield* fileMissing(join(dayDir, "human.jsonl"))).toBe(true);
      }),
    ),
  );

  it.effect("size retention keeps a day that still has a human label", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const jpeg = yield* tinyJpeg(10);
        const settings = baseSettings(dir, { dataMaxBytes: 3_000 });
        const layer = Layer.provideMerge(makeLabelStore(), Layer.succeed(SettingsConfig, settings));
        const oldDay = join(dir, "1969-12-31");
        yield* Effect.promise(async () => {
          await mkdir(join(oldDay, "frames"), { recursive: true });
          await writeFile(join(oldDay, "frames", "1.jpg"), Buffer.alloc(4_000, 1));
        });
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
            channel: "bar_app",
            at: 1_500,
          });
          yield* Effect.promise(() =>
            writeFile(join(dir, "1970-01-01", "extra.bin"), Buffer.alloc(4_000, 2)),
          );
          yield* store.runRetention();
        }).pipe(Effect.provide(layer));

        const entries = yield* Effect.promise(() => readdir(dir));
        expect(entries).not.toContain("1969-12-31");
        expect(entries).toContain("1970-01-01");
        expect(yield* fileMissing(join(dir, "1970-01-01", "frames", "1000.jpg"))).toBe(false);
      }),
    ),
  );

  it.effect("a retention rewrite does not drop a save that runs at the same time", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const rewriteEntered = yield* Deferred.make<void>();
        const releaseRewrite = yield* Deferred.make<void>();
        let rewriting = false;
        let appendsDuringRewrite = 0;
        const pauseOnLabels = (path: string) =>
          Effect.gen(function* () {
            if (!path.endsWith("/labels.jsonl")) {
              return;
            }
            rewriting = true;
            yield* Deferred.succeed(rewriteEntered, undefined);
            yield* Deferred.await(releaseRewrite);
            rewriting = false;
          });
        const fs: LabelStoreFs = {
          ...labelStoreFs,
          writeText: (path, text) =>
            pauseOnLabels(path).pipe(Effect.andThen(labelStoreFs.writeText(path, text))),
          removeFile: (path) =>
            pauseOnLabels(path).pipe(Effect.andThen(labelStoreFs.removeFile(path))),
          appendLine: (path, line) =>
            Effect.gen(function* () {
              if (rewriting) {
                appendsDuringRewrite += 1;
              }
              return yield* labelStoreFs.appendLine(path, line);
            }),
        };
        const settings = baseSettings(dir, { labelStoreDays: 1, frameStoreDays: 1 });
        const layer = Layer.provideMerge(
          makeLabelStore(fs),
          Layer.succeed(SettingsConfig, settings),
        );
        const jpeg = yield* tinyJpeg(15);
        const newAt = 72_001_000;

        yield* Effect.gen(function* () {
          const store = yield* LabelStore;
          yield* store.save(saveInput(jpeg, [guestLabel(false)], 1_000));
          yield* TestClock.adjust(30 * 60 * 60 * 1_000);
          const retention = yield* store.runRetention().pipe(Effect.forkChild);
          yield* Deferred.await(rewriteEntered);
          const saved = yield* store
            .save(saveInput(jpeg, [guestLabel(false)], newAt))
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          expect(appendsDuringRewrite).toBe(0);
          yield* Deferred.succeed(releaseRewrite, undefined);
          yield* Fiber.join(retention);
          yield* Fiber.join(saved);
        }).pipe(Effect.provide(layer));

        const text = yield* Effect.promise(() =>
          readFile(join(dir, "1970-01-01", "labels.jsonl"), "utf8"),
        );
        expect(text).toContain(`"frameId":"${String(newAt)}"`);
        expect(text).not.toContain('"frameId":"1000"');
        expect(appendsDuringRewrite).toBe(0);
      }),
    ),
  );
});
