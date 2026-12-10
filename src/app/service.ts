import { Duration, Effect, Schedule, Stream } from "effect";
import { DEFAULT_GEMINI_MODEL, type Settings, SettingsConfig } from "../config/Config.ts";
import type { VisitSettings } from "../core/visit.ts";
import { encodeZoneShape } from "../core/zones.ts";
import { makeFrameStream } from "../frames/frameStream.ts";
import { evaluationStoreRetention } from "../label/EvaluationStore.ts";
import { labelStoreRetention } from "../label/LabelStore.ts";
import { LlmUsage } from "../label/LlmUsage.ts";
import { cameraStatusStream } from "./cameraStatus.ts";
import { runFramePipeline } from "./framePipeline.ts";
import { runReception } from "./reception.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";
import { ClientApiEvents } from "../web/api/ClientApiEvents.ts";
import { runDashboardHttpServer } from "../web/server.ts";

export const visitSettingsFrom = (settings: Settings): VisitSettings => ({
  waitMs: (settings.waitSeconds ?? 10) * 1_000,
  visitGoneMs: (settings.visitGoneSeconds ?? 180) * 1_000,
  reopenCooldownMs: (settings.visitReopenCooldownSeconds ?? 120) * 1_000,
  reminderMs: (settings.reminderSeconds ?? 60) * 1_000,
  maxReminders: settings.maxReminders ?? 5,
});

const warnLegacyEmptySeconds = Effect.gen(function* () {
  if (process.env.AI_RECEPTION_EMPTY_SECONDS !== undefined) {
    yield* Effect.logWarning({
      event: "config_deprecated",
      key: "AI_RECEPTION_EMPTY_SECONDS",
      replacement: "AI_RECEPTION_VISIT_GONE_SECONDS",
    });
  }
});

// No secrets. The camera URL has no credentials, but only the host is logged.
const logStartup = (settings: Settings) =>
  Effect.logInfo({
    event: "service_start",
    frameSeconds: settings.frameSeconds ?? 2,
    guestZone: encodeZoneShape(settings.guestZone),
    staffZone: settings.staffZone === undefined ? undefined : encodeZoneShape(settings.staffZone),
    geminiModel: settings.geminiModel ?? DEFAULT_GEMINI_MODEL,
    llmMaxCallsPerMinute: settings.llmMaxCallsPerMinute ?? 12,
    waitSeconds: settings.waitSeconds ?? 10,
    visitGoneSeconds: settings.visitGoneSeconds ?? 180,
    visitReopenCooldownSeconds: settings.visitReopenCooldownSeconds ?? 120,
    reminderSeconds: settings.reminderSeconds ?? 60,
    maxReminders: settings.maxReminders ?? 5,
    cameraStaleSeconds: settings.cameraStaleSeconds ?? 30,
    dahuaHost: settings.dahuaUrl.host,
  });

const logReceptionChanges = Effect.gen(function* () {
  const reception = yield* ReceptionStateService;
  const clientApi = yield* ClientApiEvents;
  yield* Stream.runForEach(reception.changes, ({ state, zone, change, at }) =>
    Effect.andThen(
      Effect.logInfo({ event: "reception_change", state, zone, change, at }),
      clientApi.publishState,
    ),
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
  yield* warnLegacyEmptySeconds;
  yield* logStartup(settings);
  const { stream, status } = yield* makeFrameStream(settings.frameSeconds ?? 2);
  const reception = yield* ReceptionStateService;
  yield* Effect.all(
    [
      logReceptionChanges,
      logLlmUsage,
      runFramePipeline(stream),
      labelStoreRetention,
      evaluationStoreRetention,
      runReception({
        settings: visitSettingsFrom(settings),
        occupancy: reception.occupancy,
        camera: cameraStatusStream(status, (settings.cameraStaleSeconds ?? 30) * 1_000),
      }),
      runDashboardHttpServer,
    ],
    { concurrency: "unbounded", discard: true },
  );
});
