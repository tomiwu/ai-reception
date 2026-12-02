import { Duration, Effect, Schedule, Stream } from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import type { VisitSettings } from "../core/visit.ts";
import { encodeZoneShape } from "../core/zones.ts";
import { makeFrameStream } from "../frames/frameStream.ts";
import { labelStoreRetention } from "../label/LabelStore.ts";
import { LlmUsage } from "../label/LlmUsage.ts";
import { cameraStatusStream } from "./cameraStatus.ts";
import { runFramePipeline } from "./framePipeline.ts";
import { runReception } from "./reception.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";
import { VisitNotifyGateLive } from "./VisitNotifyGate.ts";
import { runDashboardHttpServer } from "../web/server.ts";

export const visitSettingsFrom = (settings: Settings): VisitSettings => ({
  waitMs: (settings.waitSeconds ?? 10) * 1_000,
  emptyMs: (settings.emptySeconds ?? 15) * 1_000,
  reminderMs: (settings.reminderSeconds ?? 60) * 1_000,
  maxReminders: settings.maxReminders ?? 5,
});

// No secrets. The camera URL has no credentials, but only the host is logged.
const logStartup = (settings: Settings) =>
  Effect.logInfo({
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
    cameraStaleSeconds: settings.cameraStaleSeconds ?? 30,
    dahuaHost: settings.dahuaUrl.host,
  });

import { ClientApiEvents } from "../web/api/ClientApiEvents.ts";

const logReceptionChanges = Effect.gen(function* () {
  const reception = yield* ReceptionStateService;
  const clientApi = yield* ClientApiEvents;
  yield* Stream.runForEach(reception.changes, ({ state, zone, change, at }) =>
    Effect.gen(function* () {
      yield* Effect.logInfo({ event: "reception_change", state, zone, change, at });
      yield* clientApi.publishState;
    }),
  );
});

const logLlmUsage = Effect.gen(function* () {
  const usage = yield* LlmUsage;
  const snapshot = yield* usage.drain();
  yield* Effect.logInfo({ event: "llm_usage_period", ...snapshot });
}).pipe(Effect.delay(Duration.minutes(10)), Effect.repeat(Schedule.forever));

// Frames -> zone crops -> gated labels -> occupancy -> visit machine -> Telegram.
export const runService = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  yield* logStartup(settings);
  const { stream, status } = yield* makeFrameStream(settings.frameSeconds ?? 2);
  const reception = yield* ReceptionStateService;
  yield* Effect.all(
    [
      logReceptionChanges,
      logLlmUsage,
      runFramePipeline(stream),
      labelStoreRetention,
      runReception({
        settings: visitSettingsFrom(settings),
        occupancy: reception.occupancy,
        camera: cameraStatusStream(status, (settings.cameraStaleSeconds ?? 30) * 1_000),
      }).pipe(Effect.provide(VisitNotifyGateLive)),
      runDashboardHttpServer,
    ],
    { concurrency: "unbounded", discard: true },
  );
});
