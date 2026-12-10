import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Logger, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { PERSON_FILTER_EMPTY_CONFIDENCE } from "../../src/core/staffOccupancy.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import { FaceBlur, FaceBlurError, FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { Labeler, LabelerBadResponse, type ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import { LocalClassifierError, LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { LocalClassifierTest } from "../../src/label/LocalClassifierTest.ts";
import { PersonDetectorError } from "../../src/label/PersonDetector.ts";
import {
  type PersonDetectorScriptEntry,
  PersonDetectorTest,
  PersonDetectorTestRecorder,
} from "../../src/label/PersonDetectorTest.ts";
import { ShadowEvaluationNoop } from "../../src/label/ShadowEvaluation.ts";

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
  visitGoneSeconds: 180,
  visitReopenCooldownSeconds: 120,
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
  motionGate: "on",
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  faceBlur: "off",
  ...overrides,
});

const testLayer = (
  script: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerBadResponse>,
  cfg: Settings,
  detectorScript: ReadonlyArray<PersonDetectorScriptEntry> = [],
) => {
  const config = Layer.succeed(SettingsConfig, cfg);
  return Layer.provideMerge(
    makeGatedLabeler(),
    Layer.mergeAll(
      config,
      LlmReplayBudgetLive.pipe(Layer.provide(config)),
      LabelerTest(script),
      PersonDetectorTest(detectorScript),
      LocalClassifierNoop,
      FaceBlurNoop,
      ShadowEvaluationNoop,
    ),
  );
};

const localGuest = (persons: number, confidence: number, at = 0): ZoneLabel => ({
  zone: "guest",
  persons,
  confidence,
  model: "local-test",
  at,
});

const localLayer = (
  script: Parameters<typeof LocalClassifierTest>[0],
  cfg: Settings,
  labelScript: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerBadResponse>,
  detectorScript: ReadonlyArray<PersonDetectorScriptEntry> = [],
) => {
  const config = Layer.succeed(SettingsConfig, cfg);
  return Layer.provideMerge(
    makeGatedLabeler(),
    Layer.mergeAll(
      config,
      LlmReplayBudgetLive.pipe(Layer.provide(config)),
      LabelerTest(labelScript),
      PersonDetectorTest(detectorScript),
      LocalClassifierTest(script),
      FaceBlurNoop,
      ShadowEvaluationNoop,
    ),
  );
};

const labelInput = (crops: ReadonlyArray<ZoneCrop>) => ({
  frameJpeg: tinyJpeg,
  crops,
});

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

        const first = yield* labeler.label(labelInput([unchanged]));
        expect(first.labels[0]?.reused).toBe(false);

        for (let step = 0; step < 150; step++) {
          yield* TestClock.adjust(2_000);
          yield* labeler.label(labelInput([unchanged]));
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
        const result = yield* labeler.label(labelInput([crop("guest", thumb(index * 5))]));
        expect(result.labels[0]?.reused).toBe(index >= 12);
        expect(result.gate.reason).toBe(index === 0 ? "first" : "changed");
      }
      expect(yield* recorder.callCount).toBe(12);

      yield* TestClock.adjust(21_000);
      yield* labeler.label(labelInput([crop("guest", thumb(250))]));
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
      const first = yield* labeler.label(labelInput([crop("guest", thumb(1))]));
      expect(first.labels[0]?.reused).toBe(false);
      expect(first.gate.reason).toBe("first");

      yield* TestClock.adjust(1_000);
      const changed = yield* labeler.label(labelInput([crop("guest", thumb(50))]));
      expect(changed.labels[0]?.reused).toBe(true);
      expect(changed.labels[0]?.persons).toBe(1);
      expect(changed.gate.reason).toBe("changed");

      yield* TestClock.adjust(61_000);
      const failed = yield* labeler.label(labelInput([crop("guest", thumb(80))])).pipe(Effect.flip);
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

  it.effect("stays failing after a failed call reuses a fresh label", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      yield* labeler.label(labelInput([crop("guest", thumb(1))]));
      expect((yield* labeler.health).status).toBe("ok");
      expect((yield* labeler.health).llmCallsLastHour).toBe(1);

      yield* TestClock.adjust(1_000);
      const reused = yield* labeler.label(labelInput([crop("guest", thumb(50))]));
      expect(reused.labels[0]?.reused).toBe(true);
      expect((yield* labeler.health).status).toBe("failing");
      expect((yield* labeler.health).llmCallsLastHour).toBe(2);

      yield* TestClock.adjust(1_000);
      const still = yield* labeler.label(labelInput([crop("guest", thumb(1))]));
      expect(still.gate.reason).toBe("unchanged");
      expect((yield* labeler.health).status).toBe("failing");
      expect((yield* labeler.health).llmCallsLastHour).toBe(2);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), new LabelerBadResponse({ reason: "broken" })],
          baseSettings({ maxLabelAgeSeconds: 60 }),
        ),
      ),
    ),
  );

  it.effect("fails with LabelerRateLimited when the limit is reached and no label exists", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const first = yield* labeler.label(labelInput([crop("guest", thumb(1))])).pipe(Effect.flip);
      expect(first._tag).toBe("LabelerBadResponse");

      const second = yield* labeler.label(labelInput([crop("guest", thumb(1))])).pipe(Effect.flip);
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

  it.effect("gives the LLM slot back when face blur fails", () => {
    let blurFailures = 1;
    const cfg = baseSettings({ llmMaxCallsPerMinute: 1, motionThreshold: 0 });
    const config = Layer.succeed(SettingsConfig, cfg);
    const blur = Layer.succeed(FaceBlur, {
      llmCrops: (input) =>
        blurFailures > 0
          ? Effect.sync(() => {
              blurFailures -= 1;
            }).pipe(Effect.andThen(Effect.fail(new FaceBlurError({ reason: "decode_failed" }))))
          : Effect.succeed(input.crops),
      llmFrameJpeg: (input) => Effect.succeed(input.frameJpeg),
    });
    return Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const failed = yield* labeler.label(labelInput([crop("guest", thumb(1))])).pipe(Effect.flip);
      expect(failed._tag).toBe("LabelerBadResponse");
      const second = yield* labeler.label(labelInput([crop("guest", thumb(2))]));
      expect(second.labels[0]?.persons).toBe(1);
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          makeGatedLabeler(),
          Layer.mergeAll(
            config,
            LlmReplayBudgetLive.pipe(Layer.provide(config)),
            LabelerTest([guestLabels(0)]),
            PersonDetectorTest([]),
            LocalClassifierNoop,
            blur,
            ShadowEvaluationNoop,
          ),
        ),
      ),
    );
  });

  it.effect("does not reuse labels older than max label age when rate limited", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      yield* labeler.label(labelInput([crop("guest", thumb(1))]));

      yield* TestClock.adjust(30_000);
      const reused = yield* labeler.label(labelInput([crop("guest", thumb(50))]));
      expect(reused.labels[0]?.reused).toBe(true);

      yield* TestClock.adjust(31_000);
      const failed = yield* labeler.label(labelInput([crop("guest", thumb(90))])).pipe(Effect.flip);
      expect(failed._tag).toBe("LabelerBadResponse");

      yield* TestClock.adjust(1_000);
      const limited = yield* labeler
        .label(labelInput([crop("guest", thumb(130))]))
        .pipe(Effect.flip);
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
          yield* labeler.label(labelInput([crop("guest", thumb(index * 20))]));
        }
        expect(warnings).toHaveLength(1);

        yield* TestClock.adjust(60_000);
        for (let index = 0; index < 3; index++) {
          yield* labeler.label(labelInput([crop("guest", thumb(200 - index * 20))]));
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
      const config = Layer.succeed(SettingsConfig, baseSettings());
      const layer = Layer.provideMerge(
        makeGatedLabeler(),
        Layer.mergeAll(
          config,
          LlmReplayBudgetLive.pipe(Layer.provide(config)),
          slowLabeler,
          PersonDetectorTest([]),
          LocalClassifierNoop,
          FaceBlurNoop,
          ShadowEvaluationNoop,
        ),
      );
      const results = yield* Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        const both = yield* Effect.all(
          [
            labeler.label(labelInput([crop("guest", thumb(1))])),
            labeler.label(labelInput([crop("guest", thumb(1))])),
          ],
          { concurrency: 2 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust(2_000);
        return yield* Fiber.join(both);
      }).pipe(Effect.provide(layer));

      expect(calls).toBe(1);
      expect(results.map((outcome) => outcome.labels[0]?.reused)).toEqual([false, true]);
    }),
  );

  it.effect("skips the LLM on an empty frame when the person filter is on", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      yield* TestClock.adjust(120_000);
      const outcome = yield* labeler.label(labelInput([crop("guest", thumb(11))]));
      expect(outcome.labels[0]?.persons).toBe(0);
      expect(outcome.labels[0]?.source).toBe("person_filter");
      expect(outcome.filter?.decision).toBe("skip_empty");
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(120_000)],
          baseSettings({
            personFilter: "on",
            llmSampleSeconds: 900,
            motionThreshold: 0,
          }),
          [[], []],
        ),
      ),
    ),
  );

  it.effect("calls the LLM for a periodic sample on an empty frame", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(5))]));
      yield* TestClock.adjust(901_000);
      const outcome = yield* labeler.label(labelInput([crop("guest", thumb(9))]));
      expect(outcome.filter?.periodicSample).toBe(true);
      expect(yield* recorder.callCount).toBe(2);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(901_000)],
          baseSettings({ personFilter: "on", motionThreshold: 0, llmSampleSeconds: 900 }),
          [[], []],
        ),
      ),
    ),
  );

  it.effect("calls the LLM when a person is in the guest zone", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(3))]));
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0)], baseSettings({ personFilter: "on", motionThreshold: 0 }), [
          [{ x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 }],
        ]),
      ),
    ),
  );

  it.effect("still calls the LLM for a guest-zone person at the daily cap", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(1))]));
      yield* TestClock.adjust(901_000);
      yield* labeler.label(labelInput([crop("guest", thumb(2))]));
      expect(yield* recorder.callCount).toBe(2);
      // A sample is due again, but the daily cap stops it.
      yield* TestClock.adjust(901_000);
      const skipped = yield* labeler.label(labelInput([crop("guest", thumb(3))]));
      expect(skipped.filter).toEqual({ decision: "skip_empty", periodicSample: false });
      yield* labeler.label(labelInput([crop("guest", thumb(4))]));
      expect(yield* recorder.callCount).toBe(3);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(901_000), guestLabels(1_802_000)],
          baseSettings({
            personFilter: "on",
            motionThreshold: 0,
            llmMaxCallsPerDay: 2,
            llmSampleSeconds: 900,
          }),
          [[], [], [], [{ x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 }]],
        ),
      ),
    ),
  );

  it.effect("falls back to the LLM when the detector fails", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(2))]));
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0)], baseSettings({ personFilter: "on", motionThreshold: 0 }), [
          new PersonDetectorError({ reason: "broken" }),
        ]),
      ),
    ),
  );

  it.effect("keeps the motion gate as the cost guard when the filter is off", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      yield* TestClock.adjust(2_000);
      const still = yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      expect(still.gate.reason).toBe("unchanged");
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0)], baseSettings({ personFilter: "off", motionGate: "off" })),
      ),
    ),
  );

  it.effect("keeps the motion gate as the cost guard when the detector fails", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      yield* TestClock.adjust(2_000);
      yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0)], baseSettings({ personFilter: "on", motionGate: "off" }), [
          new PersonDetectorError({ reason: "broken" }),
          new PersonDetectorError({ reason: "broken" }),
        ]),
      ),
    ),
  );

  it.effect("calls the LLM on a still alert candidate when the motion gate is off", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      yield* TestClock.adjust(2_000);
      const still = yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      expect(still.gate.reason).toBe("changed");
      expect(still.filter?.decision).toBe("call_llm");
      expect(yield* recorder.callCount).toBe(2);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(2_000)],
          baseSettings({ personFilter: "on", motionGate: "off" }),
          [
            [{ x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 }],
            [{ x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 }],
          ],
        ),
      ),
    ),
  );

  it.effect("does not call the detector when the filter is off", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const detector = yield* PersonDetectorTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(2))]));
      expect(yield* detector.callCount).toBe(0);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0)], baseSettings({ personFilter: "off", motionThreshold: 0 }), [
          [],
        ]),
      ),
    ),
  );

  it.effect("clears the guest on a still scene when the detector sees nobody", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const first = yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      expect(first.labels[0]?.persons).toBe(1);
      yield* TestClock.adjust(2_000);
      const still = yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      expect(still.gate.reason).toBe("unchanged");
      expect(still.labels.map(({ persons, reused }) => ({ persons, reused }))).toEqual([
        { persons: 0, reused: false },
      ]);
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0, 1)], baseSettings({ personFilter: "on", motionGate: "on" }), [
          [{ x: 0.35, y: 0.7, w: 0.1, h: 0.2, confidence: 0.9 }],
        ]),
      ),
    ),
  );

  it.effect("runs the detector again while an empty scene does not change", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      // The LLM label is too old now, so the detector runs and the frame is skipped.
      yield* TestClock.adjust(62_000);
      const skipped = yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      expect(skipped.filter?.decision).toBe("skip_empty");
      yield* TestClock.adjust(2_000);
      const still = yield* labeler.label(labelInput([crop("guest", thumb(10))]));
      // person_filter labels do not refresh motion-gate labeledAt, so the scene is too_old again.
      expect(still.gate.reason).toBe("too_old");
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer([guestLabels(0)], baseSettings({ personFilter: "on", motionGate: "on" })),
      ),
    ),
  );

  it.effect("counts a failed LLM call to the daily cap", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const failed = yield* labeler.label(labelInput([crop("guest", thumb(1))])).pipe(Effect.flip);
      expect(failed._tag).toBe("LabelerBadResponse");
      yield* TestClock.adjust(901_000);
      const skipped = yield* labeler.label(labelInput([crop("guest", thumb(50))]));
      expect(skipped.filter?.decision).toBe("skip_empty");
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        testLayer(
          [new LabelerBadResponse({ reason: "bad json" })],
          baseSettings({ personFilter: "on", llmMaxCallsPerDay: 1, llmSampleSeconds: 900 }),
        ),
      ),
    ),
  );

  it.effect("labels a staff-zone person from the detector when the daily cap is reached", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      yield* labeler.label(labelInput([crop("guest", thumb(1)), crop("staff", thumb(1))]));
      yield* TestClock.adjust(120_000);
      const outcome = yield* labeler.label(
        labelInput([crop("guest", thumb(50), 120_000), crop("staff", thumb(50), 120_000)]),
      );
      expect(outcome.filter?.decision).toBe("skip_empty");
      expect(outcome.labels.map((label) => [label.zone, label.persons, label.source])).toEqual([
        ["guest", 0, "person_filter"],
        ["staff", 1, "person_filter"],
      ]);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0)],
          baseSettings({
            personFilter: "on",
            llmMaxCallsPerDay: 1,
            staffZone: { _tag: "Rect", x: 0, y: 0, w: 0.25, h: 0.25 },
          }),
          [[], [{ x: 0.05, y: 0.05, w: 0.1, h: 0.1, confidence: 0.9 }]],
        ),
      ),
    ),
  );

  it.effect("marks a low-score overlapping staff box and a non-authoritative staff miss", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const frame = (at: number) =>
        labeler.label(
          labelInput([crop("guest", thumb(at / 1000), at), crop("staff", thumb(at / 1000), at)]),
        );
      yield* frame(0);
      yield* TestClock.adjust(120_000);
      const seen = yield* frame(120_000);
      expect(seen.filter?.decision).toBe("skip_empty");
      expect(seen.staffBoxPresent).toBe(true);
      expect(seen.labels.find((label) => label.zone === "staff")?.persons).toBe(1);

      yield* TestClock.adjust(2_000);
      const missed = yield* frame(122_000);
      expect(missed.staffBoxPresent).toBe(false);
      expect(missed.labels.map((label) => [label.zone, label.persons, label.confidence])).toEqual([
        ["guest", 0, 1],
        ["staff", 0, PERSON_FILTER_EMPTY_CONFIDENCE],
      ]);
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0)],
          baseSettings({
            personFilter: "on",
            llmMaxCallsPerDay: 1,
            staffZone: { _tag: "Rect", x: 0, y: 0, w: 0.25, h: 0.25 },
          }),
          // The box centre is outside the staff zone, and the score is below the guest threshold.
          [[], [{ x: 0.2, y: 0.05, w: 0.2, h: 0.1, confidence: 0.35 }], []],
        ),
      ),
    ),
  );

  it.effect("logs a detector error once per minute without image bytes or secrets", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const frameJpeg = new Uint8Array([0xff, 0xd8, 0x42, 0x42, 0xff, 0xd9]);
      yield* Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        for (const [step, wait] of [0, 1_000, 61_000].entries()) {
          yield* TestClock.adjust(wait);
          yield* labeler.label({ frameJpeg, crops: [crop("guest", thumb(step * 50))] });
        }
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make<unknown, void>((options) => {
              lines.push(JSON.stringify(options.message));
            }),
          ]),
        ),
      );
      const warnings = lines.filter((line) => line.includes("person_detector_unavailable"));
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("model file missing");
      for (const line of lines) {
        for (const secret of ["example-password", "example-token", "example-gemini-key"]) {
          expect(line).not.toContain(secret);
        }
        expect(line).not.toContain('"0":255');
        expect(line).not.toContain(Buffer.from(frameJpeg).toString("base64"));
      }
    }).pipe(
      Effect.provide(
        testLayer(
          [guestLabels(0), guestLabels(1_000), guestLabels(62_000)],
          baseSettings({ personFilter: "on" }),
          Array.from(
            { length: 3 },
            () => new PersonDetectorError({ reason: "model file missing" }),
          ),
        ),
      ),
    ),
  );

  it.effect("on mode reuses a local label and an LLM label without a new call", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const local = yield* labeler.label(labelInput([crop("guest", thumb(4))]));
      yield* TestClock.adjust(2_000);
      const localAgain = yield* labeler.label(labelInput([crop("guest", thumb(4))]));
      const asked = yield* labeler.label(labelInput([crop("guest", thumb(9))]));
      yield* TestClock.adjust(2_000);
      const askedAgain = yield* labeler.label(labelInput([crop("guest", thumb(9))]));
      expect(local.chosen).toBe("local");
      expect(localAgain.chosen).toBe("local");
      expect(localAgain.labels[0]?.reused).toBe(true);
      expect(localAgain.local?.[0]?.persons).toBe(1);
      expect(asked.chosen).toBe("llm");
      expect(askedAgain.chosen).toBe("llm");
      expect(askedAgain.labels[0]?.reused).toBe(true);
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        localLayer(
          [[localGuest(1, 0.95)], [localGuest(0, 0.2)]],
          baseSettings({ localMode: "on", motionThreshold: 0 }),
          [guestLabels(2_000, 4)],
        ),
      ),
    ),
  );

  it.effect("on mode does not spend the per-minute limit on a high local confidence", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const first = yield* labeler.label(labelInput([crop("guest", thumb(1))]));
      const second = yield* labeler.label(labelInput([crop("guest", thumb(2))]));
      const asked = yield* labeler.label(labelInput([crop("guest", thumb(3))]));
      const blocked = yield* labeler.label(labelInput([crop("guest", thumb(4))]));
      expect(first.labels[0]?.source).toBe("local");
      expect(first.labels[0]?.persons).toBe(1);
      expect(first.chosen).toBe("local");
      expect(second.chosen).toBe("local");
      expect(asked.labels[0]?.persons).toBe(2);
      expect(asked.chosen).toBe("llm");
      expect(blocked.labels[0]?.reused).toBe(true);
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        localLayer(
          [
            [localGuest(1, 0.95)],
            [localGuest(1, 0.95)],
            [localGuest(1, 0.2)],
            [localGuest(1, 0.2)],
          ],
          baseSettings({ localMode: "on", llmMaxCallsPerMinute: 1, motionThreshold: 0 }),
          [guestLabels(0, 2)],
        ),
      ),
    ),
  );

  it.effect("on mode keeps local labels when the person filter would call the LLM", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const outcome = yield* labeler.label(labelInput([crop("guest", thumb(8))]));
      expect(outcome.filter?.periodicSample).toBe(true);
      expect(outcome.labels[0]?.source).toBe("local");
      expect(outcome.labels[0]?.persons).toBe(1);
      expect(yield* recorder.callCount).toBe(0);
    }).pipe(
      Effect.provide(
        localLayer(
          [[localGuest(1, 0.95)]],
          baseSettings({ localMode: "on", personFilter: "on", motionThreshold: 0 }),
          [guestLabels(0, 0)],
          [[]],
        ),
      ),
    ),
  );

  it.effect("on mode asks the LLM for a low-confidence occupied guest after skip_empty", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const asked = yield* labeler.label(labelInput([crop("guest", thumb(1))]));
      expect(asked.chosen).toBe("llm");
      expect(asked.labels[0]?.persons).toBe(2);
      yield* TestClock.adjust(120_000);
      const kept = yield* labeler.label(labelInput([crop("guest", thumb(40), 120_000)]));
      expect(kept.filter?.decision).toBe("skip_empty");
      expect(kept.chosen).toBe("local");
      expect(kept.labels[0]?.persons).toBe(0);
      expect(kept.labels[0]?.source).toBe("local");
      yield* TestClock.adjust(120_000);
      const guest = yield* labeler.label(labelInput([crop("guest", thumb(80), 240_000)]));
      expect(guest.filter?.decision).toBe("skip_empty");
      expect(guest.chosen).toBe("llm");
      expect(guest.labels[0]?.persons).toBe(3);
      expect(yield* recorder.callCount).toBe(2);
    }).pipe(
      Effect.provide(
        localLayer(
          [[localGuest(1, 0.4)], [localGuest(0, 0.4, 120_000)], [localGuest(1, 0.4, 240_000)]],
          baseSettings({
            localMode: "on",
            personFilter: "on",
            motionThreshold: 0,
            llmMaxCallsPerDay: 1,
            llmSampleSeconds: 900,
          }),
          [guestLabels(0, 2), guestLabels(240_000, 3)],
          [[], [], []],
        ),
      ),
    ),
  );

  it.effect("on mode does not call the LLM when the local model fails on a skipped frame", () =>
    Effect.gen(function* () {
      const labeler = yield* GatedLabeler;
      const recorder = yield* LabelerTestRecorder;
      const fallback = yield* labeler.label(labelInput([crop("guest", thumb(3))]));
      expect(fallback.chosen).toBe("llm_fallback");
      expect(fallback.labels[0]?.persons).toBe(1);
      yield* TestClock.adjust(120_000);
      const skipped = yield* labeler.label(labelInput([crop("guest", thumb(70), 120_000)]));
      expect(skipped.filter?.decision).toBe("skip_empty");
      expect(skipped.labels[0]?.source).toBe("person_filter");
      expect(skipped.labels[0]?.persons).toBe(0);
      yield* TestClock.adjust(2_000);
      const reused = yield* labeler.label(labelInput([crop("guest", thumb(70), 122_000)]));
      expect(reused.gate.reason).toBe("too_old");
      expect(reused.labels[0]?.source).toBe("person_filter");
      expect(reused.chosen).toBeUndefined();
      expect(yield* recorder.callCount).toBe(1);
    }).pipe(
      Effect.provide(
        localLayer(
          [
            new LocalClassifierError({ reason: "broken" }),
            new LocalClassifierError({ reason: "broken" }),
            new LocalClassifierError({ reason: "broken" }),
          ],
          baseSettings({
            localMode: "on",
            personFilter: "on",
            motionThreshold: 0,
            llmMaxCallsPerDay: 1,
            llmSampleSeconds: 900,
          }),
          [guestLabels(0, 1)],
          [[], []],
        ),
      ),
    ),
  );
});
