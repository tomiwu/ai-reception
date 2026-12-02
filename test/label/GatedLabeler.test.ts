import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Logger, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { Labeler, LabelerBadResponse, type ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const thumb = (fill: number): Uint8Array => {
  const data = new Uint8Array(32 * 32);
  data.fill(fill);
  return data;
};

const crop = (zone: "guest" | "staff", thumbnail: Uint8Array, at = 0): ZoneCrop => ({
  zone,
  jpeg: tinyJpeg,
  thumbnail,
  width: 10,
  height: 10,
  at,
});

const guestLabels = (at: number, persons = 1): ReadonlyArray<ZoneLabel> => [
  {
    zone: "guest",
    persons,
    confidence: 0.9,
    model: "test",
    at,
  },
];

const baseSettings = (overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  frameSeconds: 2,
  snapshotTimeoutSeconds: 5,
  waitSeconds: 10,
  emptySeconds: 15,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  tz: "UTC",
  httpPort: 8080,
  logLevel: "info",
  guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
  cropMaxSide: 512,
  geminiApiKey: Redacted.make("example-gemini-key"),
  geminiModel: "gemini-flash-lite-latest",
  geminiBaseUrl: new URL("https://generativelanguage.googleapis.com/"),
  llmTimeoutSeconds: 15,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  ...overrides,
});

const testLayer = (
  script: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerBadResponse>,
  cfg: Settings,
) =>
  Layer.provideMerge(
    makeGatedLabeler(),
    Layer.merge(Layer.succeed(SettingsConfig, cfg), LabelerTest(script)),
  );

const collectWarnings = (warnings: Array<string>) =>
  Logger.layer([
    Logger.make<unknown, void>((options) => {
      if (options.logLevel === "Warn") {
        warnings.push(JSON.stringify(options.message));
      }
    }),
  ]);

describe("GatedLabeler", () => {
  it.effect(
    "makes one LLM call for identical frames over five minutes plus one per max label age",
    () =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const recorder = yield* LabelerTestRecorder;
        const unchanged = crop("guest", thumb(10));

        const first = yield* labeler.label([unchanged]);
        expect(first.labels[0]?.reused).toBe(false);

        for (let step = 0; step < 150; step++) {
          yield* TestClock.adjust(2_000);
          yield* labeler.label([unchanged]);
        }

        // A label is too old when its age is more than 60 s. With 2 s frames,
        // the calls are at 0, 62, 124, 186 and 248 s.
        expect(yield* recorder.callCount).toBe(5);
      }).pipe(
        Effect.provide(
          testLayer(
            Array.from({ length: 5 }, (_, index) => guestLabels(index * 62_000)),
            baseSettings({ maxLabelAgeSeconds: 60 }),
          ),
        ),
      ),
  );

  it.effect("never exceeds the LLM call rate in a one-minute burst", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      for (let index = 0; index < 40; index++) {
        yield* TestClock.adjust(1_000);
        const result = yield* labeler.label([crop("guest", thumb(index * 5))]);
        expect(result.labels[0]?.reused).toBe(index >= 12);
        expect(result.gate.reason).toBe(index === 0 ? "first" : "changed");
      }
      expect(yield* recorder.callCount).toBe(12);

      yield* TestClock.adjust(21_000);
      yield* labeler.label([crop("guest", thumb(250))]);
      expect(yield* recorder.callCount).toBe(13);
    }).pipe(
      Effect.provide(
        testLayer(
          Array.from({ length: 13 }, (_, at) => guestLabels(at)),
          baseSettings({ llmMaxCallsPerMinute: 12, motionThreshold: 0 }),
        ),
      ),
    ),
  );

  it.effect("reuses labels after inner failure until max label age", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const first = yield* labeler.label([crop("guest", thumb(1))]);
      expect(first.labels[0]?.reused).toBe(false);
      expect(first.gate.reason).toBe("first");

      yield* TestClock.adjust(1_000);
      const changed = yield* labeler.label([crop("guest", thumb(50))]);
      expect(changed.labels[0]?.reused).toBe(true);
      expect(changed.labels[0]?.persons).toBe(1);
      expect(changed.gate.reason).toBe("changed");

      yield* TestClock.adjust(61_000);
      const failed = yield* labeler.label([crop("guest", thumb(80))]).pipe(Effect.flip);
      expect(failed._tag).toBe("LabelerBadResponse");
    }).pipe(
      Effect.provide(
        testLayer(
          [
            guestLabels(0),
            new LabelerBadResponse({ reason: "broken" }),
            new LabelerBadResponse({ reason: "broken" }),
          ],
          baseSettings({ maxLabelAgeSeconds: 60 }),
        ),
      ),
    ),
  );

  it.effect("fails with LabelerRateLimited when the limit is reached and no label exists", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const first = yield* labeler.label([crop("guest", thumb(1))]).pipe(Effect.flip);
      expect(first._tag).toBe("LabelerBadResponse");

      const second = yield* labeler.label([crop("guest", thumb(1))]).pipe(Effect.flip);
      expect(second._tag).toBe("LabelerRateLimited");
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer(
          [new LabelerBadResponse({ reason: "broken" })],
          baseSettings({ llmMaxCallsPerMinute: 1 }),
        ),
      ),
    ),
  );

  it.effect("does not reuse labels older than max label age when rate limited", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      yield* labeler.label([crop("guest", thumb(1))]);

      yield* TestClock.adjust(30_000);
      const reused = yield* labeler.label([crop("guest", thumb(50))]);
      expect(reused.labels[0]?.reused).toBe(true);

      yield* TestClock.adjust(31_000);
      const failed = yield* labeler.label([crop("guest", thumb(90))]).pipe(Effect.flip);
      expect(failed._tag).toBe("LabelerBadResponse");

      yield* TestClock.adjust(1_000);
      const limited = yield* labeler.label([crop("guest", thumb(130))]).pipe(Effect.flip);
      expect(limited._tag).toBe("LabelerRateLimited");
    }).pipe(
      Effect.provide(
        testLayer(
          [
            guestLabels(0),
            new LabelerBadResponse({ reason: "broken" }),
            new LabelerBadResponse({ reason: "broken" }),
          ],
          baseSettings({ llmMaxCallsPerMinute: 2, maxLabelAgeSeconds: 60 }),
        ),
      ),
    ),
  );

  it.effect("logs one rate-limit warning per minute", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      yield* Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        for (let index = 0; index < 6; index++) {
          yield* labeler.label([crop("guest", thumb(index * 20))]);
        }
        expect(warnings).toHaveLength(1);

        yield* TestClock.adjust(60_000);
        for (let index = 0; index < 3; index++) {
          yield* labeler.label([crop("guest", thumb(200 - index * 20))]);
        }
      }).pipe(Effect.provide(collectWarnings(warnings)));

      expect(warnings).toHaveLength(2);
      expect(warnings.every((line) => line.includes("label_rate_limited"))).toBe(true);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(60_000)],
          baseSettings({ llmMaxCallsPerMinute: 1, motionThreshold: 0 }),
        ),
      ),
    ),
  );

  it.effect("makes one call for two concurrent identical first frames", () =>
    Effect.gen(function* () {
      let calls = 0;
      const slowLabeler = Layer.succeed(Labeler, {
        label: () =>
          Effect.sleep("1 second").pipe(
            Effect.map(() => {
              calls += 1;
              return guestLabels(0);
            }),
          ),
      });
      const layer = Layer.provideMerge(
        makeGatedLabeler(),
        Layer.merge(Layer.succeed(SettingsConfig, baseSettings()), slowLabeler),
      );
      const results = yield* Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const both = yield* Effect.all(
          [labeler.label([crop("guest", thumb(1))]), labeler.label([crop("guest", thumb(1))])],
          { concurrency: 2 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust(2_000);
        return yield* Fiber.join(both);
      }).pipe(Effect.provide(layer));

      expect(calls).toBe(1);
      expect(results.map((outcome) => outcome.labels[0]?.reused)).toEqual([false, true]);
    }),
  );
});
