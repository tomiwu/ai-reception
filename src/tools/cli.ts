import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import type { SettingsConfig } from "../config/Config.ts";
import { runEntry } from "../entry.ts";
import type { EvaluationReplayError } from "../label/EvaluationReplay.ts";
import type { LabelStoreWriteError } from "../label/LabelStore.ts";

export const readArg = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};

export const isDirectRun = (moduleUrl: string): boolean =>
  process.argv[1] !== undefined && moduleUrl === pathToFileURL(process.argv[1]).href;

const fail = (text: string) => {
  process.stderr.write(`${text}\n`);
  process.exitCode = 1;
};

// Runs a tool from the command line. A bad argument or a tool error gives exit code 1.
export const runTool = <A extends object>(
  name: string,
  usage: string,
  parsed: A | string,
  run: (
    options: A,
  ) => Effect.Effect<void, LabelStoreWriteError | EvaluationReplayError, SettingsConfig>,
): void => {
  if (typeof parsed === "string") {
    fail(`${name}: ${parsed}\nusage: ${usage}`);
    return;
  }
  runEntry(
    run(parsed).pipe(
      Effect.catchTag("LabelStoreWriteError", (error) =>
        Effect.sync(() => fail(`${name} failed: ${error.reason}`)),
      ),
    ),
  );
};
