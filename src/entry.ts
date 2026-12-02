import { NodeRuntime } from "@effect/platform-node";
import { Cause, Effect } from "effect";
import { ConfigError, ConfigLive, type SettingsConfig } from "./config/Config.ts";
import { JsonLoggerLive } from "./logging/jsonLogger.ts";

const printAndFail = (text: string) =>
  Effect.sync(() => {
    process.stderr.write(`${text}\n`);
    process.exitCode = 1;
  });

// Runs a command with the settings and the JSON logger. SIGINT and SIGTERM interrupt it.
// A bad setting prints one clear line and gives exit code 1.
export const runEntry = <E>(program: Effect.Effect<void, E, SettingsConfig>): void =>
  NodeRuntime.runMain(
    program.pipe(
      Effect.provide(JsonLoggerLive),
      Effect.provide(ConfigLive),
      Effect.catchIf(ConfigError.is, (error) => printAndFail(error.message)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : printAndFail(Cause.pretty(cause)),
      ),
    ),
    { disableErrorReporting: true },
  );
