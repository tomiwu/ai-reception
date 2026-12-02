import { NodeRuntime } from "@effect/platform-node";
import { Cause, Effect } from "effect";
import { ConfigError, ConfigLive } from "./config/Config.ts";
import { JsonLoggerLive } from "./logging/jsonLogger.ts";

const printAndFail = (text: string) =>
  Effect.sync(() => {
    process.stderr.write(`${text}\n`);
    process.exitCode = 1;
  });

// Runs a command with the settings and the JSON logger. SIGINT and SIGTERM interrupt it.
// A bad setting prints one clear line and gives exit code 1.
export const runEntry = <E, R>(program: Effect.Effect<void, E, R>): void =>
  NodeRuntime.runMain(
    program.pipe(
      Effect.provide(JsonLoggerLive),
      Effect.provide(ConfigLive),
      Effect.catchIf(ConfigError.is, (error) => printAndFail(error.message)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : printAndFail(Cause.pretty(cause)),
      ),
    ) as Effect.Effect<void>,
    { disableErrorReporting: true },
  );
