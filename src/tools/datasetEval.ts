import { join } from "node:path";
import { Console, Effect } from "effect";
import {
  buildFalseAlarmEval,
  buildGroupedEval,
  formatEvalTable,
} from "../core/dataset/evalReport.ts";
import { parseManifestCsv, parsePredictionsCsv } from "../core/dataset/manifestCsv.ts";
import type { TruthMode } from "../core/dataset/types.ts";
import { LabelStoreWriteError, labelStoreFs } from "../label/LabelStore.ts";
import { isDirectRun, readArg, runTool } from "./cli.ts";

export type EvalCliOptions = {
  readonly datasetDir: string;
  readonly predictionsPath: string;
  readonly truth: TruthMode;
  readonly jsonOut: string | undefined;
};

const readRequired = (path: string) =>
  labelStoreFs
    .readText(path)
    .pipe(
      Effect.flatMap((text) =>
        text === undefined
          ? Effect.fail(new LabelStoreWriteError({ reason: `missing file ${path}` }))
          : Effect.succeed(text),
      ),
    );

export const runDatasetEval = (
  options: EvalCliOptions,
): Effect.Effect<void, LabelStoreWriteError> =>
  Effect.gen(function* () {
    const manifest = parseManifestCsv(
      yield* readRequired(join(options.datasetDir, "manifest.csv")),
    );
    const predictions = parsePredictionsCsv(yield* readRequired(options.predictionsPath));
    const paths = new Set(manifest.map((row) => row.path));
    const falseAlarms = buildFalseAlarmEval(manifest, predictions);
    const groups = buildGroupedEval(manifest, predictions, options.truth);
    const report = {
      truth: options.truth,
      predictions: predictions.length,
      unmatchedPredictions: predictions.filter((row) => !paths.has(row.path)).length,
      groups,
      falseAlarms,
    };
    yield* Console.log(
      `truth ${report.truth} predictions ${report.predictions} unmatched ${report.unmatchedPredictions}\n${formatEvalTable(groups, falseAlarms)}`,
    );
    const jsonPath = options.jsonOut ?? join(options.datasetDir, "eval.json");
    yield* labelStoreFs.writeText(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    yield* Console.log(`dataset eval json ${jsonPath}`);
  });

// Gives the options, or the error text for a missing or bad argument.
export const parseEvalArgs = (args: ReadonlyArray<string>): EvalCliOptions | string => {
  const datasetDir = readArg(args, "--dataset");
  const predictionsPath = readArg(args, "--predictions");
  const truth = readArg(args, "--truth") ?? "explicit";
  if (datasetDir === undefined || predictionsPath === undefined) {
    return "missing --dataset <dir> or --predictions <file.csv>";
  }
  if (truth !== "explicit" && truth !== "human") {
    return `bad value for --truth: ${truth}`;
  }
  return { datasetDir, predictionsPath, truth, jsonOut: readArg(args, "--json-out") };
};

if (isDirectRun(import.meta.url)) {
  runTool(
    "dataset:eval",
    "dataset:eval -- --dataset <dir> --predictions <file.csv> [--truth explicit|human] [--json-out <file>]",
    parseEvalArgs(process.argv.slice(2)),
    runDatasetEval,
  );
}
