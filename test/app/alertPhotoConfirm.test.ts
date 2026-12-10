import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Layer, Option, Redacted, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import sharp from "sharp";
import { AlertFrames, AlertFramesLive } from "../../src/app/AlertFrames.ts";
import {
  AlertPhotoConfirm,
  AlertPhotoConfirmLive,
  type AlertPhotoConfirmOutcome,
} from "../../src/app/AlertPhotoConfirm.ts";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { runReception } from "../../src/app/reception.ts";
import { VisitStateStoreMemory } from "../../src/app/VisitStateStore.ts";
import { visitGateTestLayer } from "../helpers/visitTestLayers.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import {
  type LiveOperatorSettings,
  LiveOperatorSettingsTest,
  liveOperatorSettingsTest,
} from "../../src/config/LiveOperatorSettings.ts";
import { defaultOperatorSettingsPayload } from "../../src/core/operatorSettings.ts";
import {
  type Decision1ScriptEntry,
  Decision1LabelerTest,
} from "../../src/label/Decision1LabelerTest.ts";
import type { Occupancy } from "../../src/core/visit.ts";
import { ImageOpsLive } from "../../src/frames/ImageOps.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { LabelerTimeout, type ZoneLabel } from "../../src/label/Labeler.ts";
import {
  LabelerTest,
  LabelerTestRecorder,
  type LabelScriptEntry,
} from "../../src/label/LabelerTest.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { Notifier, type NotifierService } from "../../src/notify/Notifier.ts";
import { ReviewNoop } from "../../src/notify/Review.ts";
import { TelegramClient, type TelegramClientService } from "../../src/notify/TelegramClient.ts";
import { ActiveVisit, UpdatesLive } from "../../src/notify/Updates.ts";

const settings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 0.5, h: 1 },
  staffZone: { _tag: "Rect", x: 0.5, y: 0, w: 0.5, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  labelStore: "off",
  tz: "UTC",
};

const grayJpeg = Effect.promise(() =>
  sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 90, g: 90, b: 90 } } })
    .jpeg()
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer)),
);

const answer = (guest: number, staff: number): ReadonlyArray<ZoneLabel> => [
  { zone: "guest", persons: guest, confidence: 0.9, model: "gemini-test", at: 0 },
  { zone: "staff", persons: staff, confidence: 0.9, model: "gemini-test", at: 0 },
];

const confirmLayer = (
  script: ReadonlyArray<LabelScriptEntry>,
  extra: Partial<Settings> = {},
  decision1: {
    readonly operator?: Layer.Layer<LiveOperatorSettings>;
    readonly script?: ReadonlyArray<Decision1ScriptEntry>;
  } = {},
) => {
  const config = Layer.succeed(SettingsConfig, { ...settings, ...extra });
  const reception = ReceptionStateServiceLive({
    occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
    staff: { minConfidence: 0.5 },
    hasStaffZone: true,
  });
  const labeler = LabelerTest(script);
  return AlertPhotoConfirmLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        labeler,
        reception,
        FaceBlurNoop,
        PersonDetectorTest([]),
        ImageOpsLive,
        LlmReplayBudgetLive.pipe(Layer.provide(config)),
        decision1.operator ?? LiveOperatorSettingsTest,
        Decision1LabelerTest(decision1.script ?? []),
      ),
    ),
    Layer.provide(config),
  );
};

const confirmPhoto = Effect.gen(function* () {
  const confirm = yield* AlertPhotoConfirm;
  return yield* confirm.confirm({ jpeg: yield* grayJpeg, at: 5_000 }, "visit-10000");
});

describe("AlertPhotoConfirmLive", () => {
  it.effect("sends when Gemini sees a guest and no staff on the photo", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Send" });
      const crops = (yield* (yield* LabelerTestRecorder).crops)[0] ?? [];
      expect(crops.map((crop) => crop.zone)).toEqual(["guest", "staff"]);
      expect((yield* (yield* ReceptionStateService).current).staff).toBe(false);
    }).pipe(Effect.provide(confirmLayer([answer(1, 0)]))),
  );

  it.effect("blocks when Gemini sees staff, and marks staff present", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Blocked" });
      expect((yield* (yield* ReceptionStateService).current).staff).toBe(true);
    }).pipe(Effect.provide(confirmLayer([answer(1, 1)]))),
  );

  it.effect("blocks when Gemini sees no guest", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Blocked" });
    }).pipe(Effect.provide(confirmLayer([answer(0, 0)]))),
  );

  it.effect("falls back when Gemini fails", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Fallback", reason: "LabelerTimeout" });
    }).pipe(Effect.provide(confirmLayer([new LabelerTimeout({})]))),
  );

  it.effect("falls back without a call when the daily quota is used", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Blocked" });
      expect(yield* confirmPhoto).toEqual({ _tag: "Fallback", reason: "daily_quota" });
      expect(yield* (yield* LabelerTestRecorder).callCount).toBe(1);
    }).pipe(Effect.provide(confirmLayer([answer(1, 1)], { llmMaxCallsPerDay: 1 }))),
  );
});

describe("AlertPhotoConfirmLive with Decision 1 live", () => {
  const decision1Live = liveOperatorSettingsTest({
    ...defaultOperatorSettingsPayload(),
    liveAlertEvaluator: "decision1",
  });
  const answers = (noul: Record<string, number>): Decision1ScriptEntry => ({
    ok: true,
    modelId: "decision1-test",
    questionListVersionId: "test",
    answers: Object.entries(noul).map(([questionId, value]) => ({
      questionId,
      noul: value,
      confidence: 0.9,
    })),
    latencyMs: 1,
    inputTokens: 1,
    costUsdEstimate: 0,
  });
  const layer = (script: ReadonlyArray<Decision1ScriptEntry>) =>
    confirmLayer([], {}, { operator: decision1Live, script });

  it.effect("sends when the alert_gate answers allow it, with no Flash-Lite call", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Send" });
      expect(yield* (yield* LabelerTestRecorder).callCount).toBe(0);
    }).pipe(
      Effect.provide(
        // "passing_by" is an info question. It does not block the alert.
        layer([answers({ waiting_guest: 0.9, staff_present: 0.1, passing_by: 0.9 })]),
      ),
    ),
  );

  it.effect("blocks when an alert_gate answer does not allow it", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Blocked" });
    }).pipe(Effect.provide(layer([answers({ waiting_guest: 0.9, staff_present: 0.8 })]))),
  );

  it.effect("blocks when an alert_gate answer is missing", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Blocked" });
    }).pipe(Effect.provide(layer([answers({ waiting_guest: 0.9 })]))),
  );

  it.effect("blocks and does not fall back when Decision 1 fails", () =>
    Effect.gen(function* () {
      expect(yield* confirmPhoto).toEqual({ _tag: "Blocked" });
    }).pipe(Effect.provide(layer([{ ok: false, reason: "timeout", latencyMs: 1 }]))),
  );
});

describe("runReception alert-photo retry", () => {
  const telegram: TelegramClientService = {
    sendMessage: () => Effect.succeed({ messageId: 1 }),
    sendPhoto: () => Effect.succeed({ messageId: 1 }),
    sendReply: () => Effect.void,
    editMessageText: () => Effect.void,
    editMessageCaption: () => Effect.void,
    editMessageReplyMarkup: () => Effect.void,
    answerCallbackQuery: () => Effect.void,
    getUpdates: () => Effect.never,
  };

  // The guest waits from 0 s. The first alert is due at 10 s. The retry time is 30 s.
  const run = (
    outcomes: ReadonlyArray<AlertPhotoConfirmOutcome>,
    occupancy: Stream.Stream<Occupancy>,
  ) =>
    Effect.gen(function* () {
      const activeVisit = yield* Ref.make(Option.none<string>());
      const confirmTimes = yield* Ref.make<ReadonlyArray<number>>([]);
      const sentAt = yield* Ref.make<ReadonlyArray<number>>([]);
      const config = Layer.succeed(SettingsConfig, { ...settings, alertGeminiRetrySeconds: 30 });
      const notifier: NotifierService = {
        restoreVisitMessage: () => Effect.void,
        sendWait: (visit) =>
          Ref.update(sentAt, (items) => [...items, visit.startedAtMillis]).pipe(
            Effect.as({ messageId: 1001, hasPhoto: false }),
          ),
        sendReminder: () => Effect.void,
        sendEventReply: () => Effect.void,
        edit: () => Effect.void,
      };
      const confirm = Layer.succeed(AlertPhotoConfirm, {
        confirm: () =>
          Effect.gen(function* () {
            const times = yield* Ref.updateAndGet(confirmTimes, (items) => [
              ...items,
              items.length,
            ]);
            return outcomes[times.length - 1] ?? { _tag: "Send" };
          }),
      });
      const layers = Layer.mergeAll(
        AlertFramesLive,
        confirm,
        VisitStateStoreMemory,
        visitGateTestLayer,
        Layer.succeed(Notifier, notifier),
        Layer.succeed(ActiveVisit, activeVisit),
        ReviewNoop,
        UpdatesLive.pipe(
          Layer.provide(Layer.succeed(TelegramClient, telegram)),
          Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
          Layer.provide(ReviewNoop),
        ),
      ).pipe(Layer.provideMerge(config));
      const jpeg = yield* grayJpeg;
      const fiber = yield* Effect.gen(function* () {
        yield* (yield* AlertFrames).noteAlertPhotoCandidate({ jpeg, at: 5_000 });
        return yield* runReception({
          settings: {
            waitMs: 10_000,
            visitGoneMs: 15_000,
            reopenCooldownMs: 120_000,
            reminderMs: 600_000,
            maxReminders: 1,
          },
          occupancy,
          camera: Stream.never,
        }).pipe(Effect.forkDetach);
      }).pipe(Effect.provide(layers));

      const checks: Array<{ confirms: number; sent: number }> = [];
      for (const step of [10_000, 29_000, 1_000]) {
        yield* TestClock.adjust(step);
        for (let turn = 0; turn < 20; turn += 1) {
          yield* Effect.yieldNow;
        }
        checks.push({
          confirms: (yield* Ref.get(confirmTimes)).length,
          sent: (yield* Ref.get(sentAt)).length,
        });
      }
      yield* Fiber.interrupt(fiber);
      return { checks, sentStartedAt: yield* Ref.get(sentAt) };
    });

  it.effect("checks a blocked visit again after the retry time, not before", () =>
    Effect.gen(function* () {
      const guestWaits = Stream.make({ guest: true, staff: false, at: 0 });
      const { checks } = yield* run([{ _tag: "Blocked" }, { _tag: "Send" }], guestWaits);
      expect(checks).toEqual([
        { confirms: 1, sent: 0 },
        { confirms: 1, sent: 0 },
        { confirms: 2, sent: 1 },
      ]);
    }),
  );

  it.effect("sends one first alert with the same visit after a blocked alert and a gap", () =>
    Effect.gen(function* () {
      // A 10 s gap is shorter than the gone time (15 s). The retry at 40 s uses visit-10000.
      const flicker = Stream.concat(
        Stream.make<Array<Occupancy>>({ guest: true, staff: false, at: 0 }),
        Stream.fromEffect(
          Effect.as(Effect.sleep(Duration.millis(15_000)), {
            guest: false,
            staff: false,
            at: 15_000,
          }),
        ),
      ).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.as(Effect.sleep(Duration.millis(10_000)), {
              guest: true,
              staff: false,
              at: 25_000,
            }),
          ),
        ),
      );
      const { checks, sentStartedAt } = yield* run(
        [{ _tag: "Blocked" }, { _tag: "Send" }],
        flicker,
      );
      expect(checks.at(-1)).toEqual({ confirms: 2, sent: 1 });
      expect(sentStartedAt).toEqual([10_000]);
    }),
  );

  it.effect("does not check a blocked visit again after staff came", () =>
    Effect.gen(function* () {
      const waits: Occupancy = { guest: true, staff: false, at: 0 };
      const served: Occupancy = { guest: true, staff: true, at: 15_000 };
      const staffCame = Stream.concat(
        Stream.make(waits),
        Stream.fromEffect(Effect.as(Effect.sleep(Duration.millis(15_000)), served)),
      );
      expect((yield* run([{ _tag: "Blocked" }], staffCame)).checks).toEqual([
        { confirms: 1, sent: 0 },
        { confirms: 1, sent: 0 },
        { confirms: 1, sent: 0 },
      ]);
    }),
  );
});
