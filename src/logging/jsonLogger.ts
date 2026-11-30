import { Layer, Logger, type LogLevel, References } from "effect";
import type { Settings } from "../config/Config.js";

const settingsLevel = (level: Settings["logLevel"]): LogLevel.LogLevel => {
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
    Layer.succeed(References.MinimumLogLevel, settingsLevel(level ?? "info")),
  );
