import { Console, Effect, Schema } from "effect";
import { makeEvaluationReplayToolLayer } from "../app/layers.ts";
import { DecisionQuestionsSchema } from "../core/decision1Questions.ts";
import type { ReplayRunRequest } from "../core/evaluationReplay.ts";
import type { ReplayComparison } from "../core/evaluationReplayCompare.ts";
import { EvaluationReplay } from "../label/EvaluationReplay.ts";
import { GEMINI_PROMPT_VERSION_ID } from "../label/gemini/GeminiLabeler.ts";
import { isDirectRun, readArg, runTool } from "./cli.ts";

export type EvaluationReplayCliOptions = {
  readonly request: ReplayRunRequest;
};

const metricText = (label: string, metrics: ReplayComparison["live"]["metrics"]): string =>
  `${label} accuracy ${metrics.accuracy ?? "—"} missed ${metrics.missedWaitingGuests} false alerts ${metrics.falseAlerts}`;

const printComparison = (comparison: ReplayComparison) =>
  Effect.gen(function* () {
    if (comparison.quotaStopped !== undefined) {
      yield* Console.log(comparison.quotaStopped);
    }
    yield* Console.log(
      `${metricText(comparison.live.label, comparison.live.metrics)} | ${metricText(comparison.replay.label, comparison.replay.metrics)} | disagreements ${comparison.disagreements.length}`,
    );
    for (const row of comparison.disagreements) {
      yield* Console.log(`disagreement ${row.frameId}`);
    }
  });

export const runEvaluationReplayCli = (options: EvaluationReplayCliOptions) =>
  Effect.gen(function* () {
    const replay = yield* EvaluationReplay;
    const comparison = yield* replay.run(options.request);
    yield* printComparison(comparison);
  });

const optionalModel = (args: ReadonlyArray<string>): { readonly modelId?: string } => {
  const modelId = readArg(args, "--model");
  return modelId === undefined ? {} : { modelId };
};

const decodeDraftQuestions = (text: string) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(DecisionQuestionsSchema))(text);

export const parseReplayArgs = (
  args: ReadonlyArray<string>,
): EvaluationReplayCliOptions | string => {
  const evaluator = readArg(args, "--evaluator");
  if (evaluator === undefined) {
    return "missing --evaluator flash_lite|decision1";
  }
  if (evaluator === "flash_lite") {
    const draftPrompt = readArg(args, "--draft-prompt");
    if (draftPrompt !== undefined) {
      if (draftPrompt.trim().length === 0) {
        return "missing --draft-prompt text";
      }
      return {
        request: { evaluator: "flash_lite", draftPrompt, ...optionalModel(args) },
      };
    }
    return {
      request: {
        evaluator: "flash_lite",
        promptVersionId: readArg(args, "--prompt-version") ?? GEMINI_PROMPT_VERSION_ID,
        ...optionalModel(args),
      },
    };
  }
  if (evaluator === "decision1") {
    const draftJson = readArg(args, "--draft-questions");
    if (draftJson !== undefined) {
      const draftQuestions = decodeDraftQuestions(draftJson);
      if (draftQuestions._tag === "None") {
        return "bad --draft-questions JSON";
      }
      return {
        request: {
          evaluator: "decision1",
          draftQuestions: draftQuestions.value,
          ...optionalModel(args),
        },
      };
    }
    const questionListVersionId = readArg(args, "--question-version");
    return {
      request: {
        evaluator: "decision1",
        ...(questionListVersionId === undefined ? {} : { questionListVersionId }),
        ...optionalModel(args),
      },
    };
  }
  return `bad --evaluator: ${evaluator}`;
};

const evaluationReplayUsage =
  "evaluation:replay -- --evaluator flash_lite|decision1 " +
  "[--prompt-version <id>] [--draft-prompt <text>] " +
  "[--question-version <id>] [--draft-questions <json>] [--model <gemini model id>]";

if (isDirectRun(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${evaluationReplayUsage}\n`);
  } else {
    runTool("evaluation:replay", evaluationReplayUsage, parseReplayArgs(args), (options) =>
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
}
