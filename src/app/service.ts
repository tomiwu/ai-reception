import { Duration, Effect, Stream } from "effect";
import { SettingsConfig, type Settings } from "../config/Config.js";
import type { VisitSettings } from "../core/visit.js";
import { encodeZoneShape } from "../core/zones.js";
import { makeFrameStream } from "../frames/frameStream.js";
import { LlmUsage } from "../label/LlmUsage.js";
import { runReception } from "./reception.js";
import { ReceptionStateService } from "./ReceptionStateService.js";
import { runFramePipeline } from "./framePipeline.js";

export const visitSettingsFrom = (settings: Settings): VisitSettings => ({
  waitMs: (settings.waitSeconds ?? 10) * 1_000,
  emptyMs: (settings.emptySeconds ?? 15) * 1_000,
  reminderMs: (settings.reminderSeconds ?? 60) * 1_000,
  maxReminders: settings.maxReminders ?? 5,
});

const cameraHost = (url: URL): string => url.host;

const logStartup = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  yield* Effect.logInfo({
    event: "service_start",
    frameSeconds: settings.frameSeconds ?? 2,
    guestZone: encodeZoneShape(settings.guestZone),
    staffZone: settings.staffZone === undefined ? undefined : encodeZoneShape(settings.staffZone),
    geminiModel: settings.geminiModel ?? "gemini-flash-lite-latest",
    llmMaxCallsPerMinute: settings.llmMaxCallsPerMinute ?? 12,
    waitSeconds: settings.waitSeconds ?? 10,
    emptySeconds: settings.emptySeconds ?? 15,
    reminderSeconds: settings.reminderSeconds ?? 60,
    maxReminders: settings.maxReminders ?? 5,
    dahuaHost: cameraHost(settings.dahuaUrl),
  });
});

const logReceptionEvents = Effect.gen(function* () {
  const reception = yield* ReceptionStateService;
  yield* reception.changes.pipe(
    Stream.runForEach((change) =>
      Effect.logInfo({
        event: "reception_change",
        state: change.state,
        zone: change.zone,
        change: change.change,
        at: change.at,
      }),
    ),
  );
});

const llmUsageReporter = Effect.gen(function* () {
  const usage = yield* LlmUsage;
  yield* Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(Duration.minutes(10));
      const snapshot = yield* usage.drain();
      yield* Effect.logInfo({
        event: "llm_usage_period",
        calls: snapshot.calls,
        promptTokens: snapshot.promptTokens,
        candidateTokens: snapshot.candidateTokens,
      });
    }),
  );
});

export const runService = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  yield* logStartup;
  const visitSettings = visitSettingsFrom(settings);
  const { stream } = yield* makeFrameStream(settings.frameSeconds ?? 2);
  const reception = yield* ReceptionStateService;
  const occupancy = reception.occupancy.pipe(
    Stream.map((snapshot) => ({
      guest: snapshot.guest && !snapshot.staff,
      at: snapshot.at,
    })),
  );

  yield* Effect.forkChild(logReceptionEvents);
  yield* Effect.forkChild(llmUsageReporter);

  yield* Effect.forkChild(runFramePipeline(stream));
  yield* runReception({ settings: visitSettings, occupancy });
});
