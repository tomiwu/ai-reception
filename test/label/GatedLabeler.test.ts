import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.js";
import type { ZoneCrop } from "../../src/frames/ImageOps.js";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.js";
import { LabelerBadResponse, type ZoneLabel } from "../../src/label/Labeler.js";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.js";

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
  telegramChatId: 111111111,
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

describe("GatedLabeler", () => {
  it.effect(
    "makes one LLM call for identical frames over five minutes plus one per max label age",
    () =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const recorder = yield* LabelerTestRecorder;
        const unchanged = crop("guest", thumb(10));

        let result = yield* labeler.label([unchanged]);
        expect(result[0]?.reused).toBe(false);

        for (let step = 0; step < 155; step++) {
          yield* TestClock.adjust(2_000);
          yield* labeler.label([unchanged]);
        }

        const count = yield* recorder.callCount;
        expect(count).toBe(6);
      }).pipe(
        Effect.provide(
          testLayer(
            Array.from({ length: 6 }, (_, index) => guestLabels(index * 60_000)),
            baseSettings({ maxLabelAgeSeconds: 60 }),
          ),
        ),
      ),
  );

  it.effect("never exceeds the LLM call rate in a one-minute burst", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      let fill = 0;
      for (let index = 0; index < 40; index++) {
        fill += 10;
        yield* labeler.label([crop("guest", thumb(fill))]);
      }
      const count = yield* recorder.callCount;
      expect(count).toBeLessThanOrEqual(12);
    }).pipe(
      Effect.provide(
        testLayer(
          Array.from({ length: 40 }, (_, at) => guestLabels(at)),
          baseSettings({ llmMaxCallsPerMinute: 12, motionThreshold: 0 }),
        ),
      ),
    ),
  );

  it.effect("reuses labels after inner failure until max label age", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const first = yield* labeler.label([crop("guest", thumb(1))]);
      expect(first[0]?.reused).toBe(false);

      yield* TestClock.adjust(1_000);
      const changed = yield* labeler.label([crop("guest", thumb(50))]);
      expect(changed[0]?.reused).toBe(true);
      expect(changed[0]?.persons).toBe(1);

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

  it.effect("logs at most one rate-limit warning per minute", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const labeler = yield* GatedLabeler;
      let fill = 0;
      for (let index = 0; index < 6; index++) {
        fill += 20;
        yield* labeler
          .label([crop("guest", thumb(fill))])
          .pipe(
            Effect.provide(
              Logger.layer([
                Logger.make<unknown, void>((options) =>
                  Effect.sync(() => warnings.push(String(options.message))),
                ),
              ]),
            ),
          );
      }
      const rateWarnings = warnings.filter((message) => message.includes("label_rate_limited"));
      expect(rateWarnings.length).toBeLessThanOrEqual(1);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(1), guestLabels(2), guestLabels(3)],
          baseSettings({ llmMaxCallsPerMinute: 1, motionThreshold: 0 }),
        ),
      ),
    ),
  );
});
