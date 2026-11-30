import { NodeRuntime } from "@effect/platform-node";
import { Cause, type Effect as EffectType, Effect, Layer } from "effect";
import { ConfigError, ConfigLive, type Settings } from "./config/Config.js";
import { makeServiceLayers } from "./app/layers.js";
import { runService } from "./app/service.js";
import { jsonLoggerLayer } from "./logging/jsonLogger.js";

const PREFIX = "AI_RECEPTION";

const logLevelFromEnv = (): Settings["logLevel"] => {
  const raw = process.env[`${PREFIX}_LOG_LEVEL`];
  if (raw === "debug" || raw === "info" || raw === "warning" || raw === "error") {
    return raw;
  }
  return "info";
};

const appLayer = makeServiceLayers().pipe(Layer.provide(ConfigLive));

const program = Effect.scoped(runService).pipe(
  Effect.provide(jsonLoggerLayer(logLevelFromEnv())),
  Effect.provide(appLayer),
);

const onConfigError = (error: ConfigError) =>
  Effect.sync(() => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });

const mainEffect = program.pipe(
  Effect.catchIf(ConfigError.is, onConfigError),
  Effect.catchCause((cause) =>
    Effect.sync(() => {
      if (!Cause.hasInterruptsOnly(cause)) {
        process.stderr.write(`${Cause.pretty(cause)}\n`);
        process.exitCode = 1;
      }
    }),
  ),
) as EffectType.Effect<void, never, never>;

NodeRuntime.runMain(mainEffect, { disableErrorReporting: true });
