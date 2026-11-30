import { Effect, Layer, Logger, type LogLevel, References } from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";

const effectLevel = (level: Settings["logLevel"]): LogLevel.LogLevel => {
  switch (level) {
    case "debug":
      return "Debug";
    case "warning":
      return "Warn";
    case "error":
      return "Error";
    default:
      return "Info";
  }
};

export const jsonLoggerLayer = (level: Settings["logLevel"]): Layer.Layer<never> =>
  Layer.mergeAll(
    Logger.layer([Logger.withConsoleLog(Logger.formatJson)]),
    Layer.succeed(References.MinimumLogLevel, effectLevel(level)),
  );

// JSON lines with the level from `AI_RECEPTION_LOG_LEVEL`.
export const JsonLoggerLive: Layer.Layer<never, never, SettingsConfig> = Layer.unwrap(
  Effect.map(SettingsConfig, (settings) => jsonLoggerLayer(settings.logLevel)),
);
