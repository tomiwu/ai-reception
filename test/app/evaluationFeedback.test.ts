import { appendFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, PubSub, Redacted, Stream } from "effect";
import { TestClock } from "effect/testing";
import { AlertFrames, AlertFramesLive } from "../../src/app/AlertFrames.ts";
import { AlertOutcomeService, AlertOutcomeServiceLive } from "../../src/app/AlertOutcomeService.ts";
import {
  ReceptionStateService,
  type ZoneChangeEvent,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import {
  EvaluationRatingsStore,
  EvaluationRatingsStoreLive,
} from "../../src/label/EvaluationRatingsStore.ts";
import { LabelStore } from "../../src/label/LabelStore.ts";
import { FeedbackSink, FeedbackSinkLive } from "../../src/web/api/FeedbackSink.ts";

const ALERT_AT = 100_000;
const ALERT_ID = `visit-${ALERT_AT}`;
const FRAME_ID = String(ALERT_AT);

const baseSettings = (dataDir: string): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir,
  outcomeWindowSeconds: 300,
  outcomeWeightFullSeconds: 60,
  outcomeWeightMin: 0.2,
});

const evaluationRecord: EvaluationRecord = {
  frameId: FRAME_ID,
  at: ALERT_AT,
  trigger: "alert_candidate",
  liveEvaluator: "flash_lite",
  yolox: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "yolox-s-onnx",
    guestCount: 1,
    staffCount: 0,
    alertCandidate: true,
  },
  flashLite: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "p1",
    zones: [
      { zone: "guest", persons: 1, confidence: 0.9 },
      { zone: "staff", persons: 0, confidence: 0.9 },
    ],
  },
  decision1: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "gemini-decision-1",
    questionListVersionId: "q1",
    answers: [
      { questionId: "waiting_guest", noul: 0.9, confidence: 0.9 },
      { questionId: "staff_present", noul: 0.1, confidence: 0.9 },
    ],
  },
};

const seedEvaluation = async (dataDir: string) => {
  const day = join(dataDir, utcDayKey(ALERT_AT));
  await mkdir(day, { recursive: true });
  await appendFile(join(day, "evaluation.jsonl"), `${JSON.stringify(evaluationRecord)}\n`, "utf8");
};

describe("FeedbackSink evaluation ratings", () => {
  it.effect("stores Telegram I am coming and false alarm as human truth", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "eval-feedback-")));
      yield* Effect.promise(() => seedEvaluation(dataDir));
      const changes = yield* PubSub.unbounded<ZoneChangeEvent>();
      const settingsLayer = Layer.succeed(SettingsConfig, baseSettings(dataDir));
      const storeLayer = Layer.mergeAll(
        Layer.succeed(LabelStore, {
          save: () => Effect.void,
          saveHuman: () => Effect.void,
          saveFeedback: () => Effect.void,
          read: () =>
            Effect.succeed([
              {
                zone: "guest",
                persons: 1,
                confidence: 0.9,
                model: "test-model",
                reused: false,
                at: ALERT_AT,
                labelSource: "llm",
              },
            ]),
          list: () => Effect.succeed([]),
          readFrameJpeg: () => Effect.succeed(undefined),
          runRetention: () => Effect.void,
        }),
        Layer.succeed(ReceptionStateService, {
          current: Effect.die("not used"),
          changes: Stream.fromPubSub(changes),
          occupancy: Stream.empty,
          observe: () => Effect.void,
        }),
      );
      const layer = FeedbackSinkLive.pipe(
        Layer.provideMerge(AlertOutcomeServiceLive),
        Layer.provideMerge(AlertFramesLive),
        Layer.provideMerge(EvaluationRatingsStoreLive.pipe(Layer.provide(settingsLayer))),
        Layer.provide(Layer.mergeAll(storeLayer, settingsLayer)),
      );

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(ALERT_AT);
        const frames = yield* AlertFrames;
        yield* frames.noteFrame(ALERT_AT);
        yield* (yield* AlertOutcomeService).start(ALERT_ID, 90_000, ALERT_AT);
        const sink = yield* FeedbackSink;
        yield* sink.record({
          alertId: ALERT_ID,
          action: "coming",
          channel: "telegram",
          by: "operator",
          at: ALERT_AT + 1_000,
        });
        const ratings = yield* EvaluationRatingsStore;
        const afterComing = yield* ratings.byFrameId();
        expect(afterComing.get(FRAME_ID)?.truth).toEqual({
          waitingGuest: true,
          staffPresent: false,
        });
        expect(afterComing.get(FRAME_ID)?.channel).toBe("telegram");

        yield* sink.record({
          alertId: ALERT_ID,
          action: "false_alert",
          channel: "telegram",
          by: "operator",
          at: ALERT_AT + 2_000,
        });
        const afterFalse = yield* ratings.byFrameId();
        expect(afterFalse.get(FRAME_ID)?.truth).toEqual({
          waitingGuest: true,
          staffPresent: true,
        });
      }).pipe(Effect.provide(layer));
    }),
  );
});
