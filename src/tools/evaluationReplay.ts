import { Console, Effect } from "effect";
import {
  decision1QuestionListVersionId,
  DEFAULT_DECISION1_QUESTIONS,
} from "../core/decision1Questions.ts";
import type { ReplayRunRequest } from "../core/evaluationReplay.ts";
import { makeEvaluationReplayToolLayer } from "../app/layers.ts";
import { EvaluationReplay } from "../label/EvaluationReplay.ts";
import { GEMINI_PROMPT_VERSION_ID } from "../label/gemini/GeminiLabeler.ts";
import { isDirectRun, readArg, runTool } from "./cli.ts";

export type EvaluationReplayCliOptions = {
  readonly request: ReplayRunRequest;
};

const printComparison = (comparison: {
  readonly live: { readonly label: string; readonly metrics: { readonly accuracy: number | null } };
  readonly replay: {
    readonly label: string;
    readonly metrics: { readonly accuracy: number | null };
  };
  readonly disagreements: ReadonlyArray<unknown>;
}) =>
  Effect.gen(function* () {
    yield* Console.log(
      `live ${comparison.live.label} accuracy ${comparison.live.metrics.accuracy ?? "—"} | ` +
        `replay ${comparison.replay.label} accuracy ${comparison.replay.metrics.accuracy ?? "—"} | ` +
        `disagreements ${comparison.disagreements.length}`,
    );
  });

export const runEvaluationReplayCli = (options: EvaluationReplayCliOptions) =>
  Effect.gen(function* () {
    const replay = yield* EvaluationReplay;
    const comparison = yield* replay.run(options.request);
    yield* printComparison(comparison);
  });

export const parseReplayArgs = (
  args: ReadonlyArray<string>,
): EvaluationReplayCliOptions | string => {
  const evaluator = readArg(args, "--evaluator");
  if (evaluator === undefined) {
    return "missing --evaluator flash_lite|decision1";
  }
  if (evaluator === "flash_lite") {
    const draftPrompt = readArg(args, "--draft-prompt");
    const promptVersionId = readArg(args, "--prompt-version") ?? GEMINI_PROMPT_VERSION_ID;
    if (draftPrompt !== undefined) {
      return {
        request: {
          evaluator: "flash_lite",
          draftPrompt,
          modelId: readArg(args, "--model"),
        },
      };
    }
    return {
      request: {
        evaluator: "flash_lite",
        promptVersionId,
        modelId: readArg(args, "--model"),
      },
    };
  }
  if (evaluator === "decision1") {
    const questionVersion =
      readArg(args, "--question-version") ??
      decision1QuestionListVersionId(DEFAULT_DECISION1_QUESTIONS);
    return {
      request: {
        evaluator: "decision1",
        questionListVersionId: questionVersion,
        modelId: readArg(args, "--model"),
      },
    };
  }
  return `bad --evaluator: ${evaluator}`;
};

const usage =
  "evaluation:replay -- --evaluator flash_lite|decision1 " +
  "[--prompt-version <id>] [--draft-prompt <text>] " +
  "[--question-version <id>] [--model <gemini model id>]";

if (isDirectRun(import.meta.url)) {
  runTool("evaluation:replay", usage, parseReplayArgs(process.argv.slice(2)), (options) =>
    runEvaluationReplayCli(options).pipe(
      Effect.provide(makeEvaluationReplayToolLayer()),
      Effect.catchTag("EvaluationReplayError", (error) =>
        Effect.sync(() => {
          process.stderr.write(`evaluation-replay: ${error.reason}\n`);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
