import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Console, Effect } from "effect";
import { buildGroupedEval } from "../core/dataset/evalReport.ts";
import { parseManifestCsv, parsePredictionsCsv } from "../core/dataset/manifestCsv.ts";
import type { TruthMode } from "../core/dataset/types.ts";
import { runEntry } from "../entry.ts";
import { LabelStoreWriteError } from "../label/LabelStore.ts";

export type EvalCliOptions = {
  readonly datasetDir: string;
  readonly predictionsPath: string;
  readonly truth: TruthMode;
  readonly jsonOut: string | undefined;
};

const formatMetricsLine = (
  label: string,
  metrics: { accuracy: number; precision: number; recall: number; f1: number },
): string =>
  `${label} accuracy=${metrics.accuracy.toFixed(4)} precision=${metrics.precision.toFixed(4)} recall=${metrics.recall.toFixed(4)} f1=${metrics.f1.toFixed(4)}`;

const toWriteError = (error: unknown) =>
  new LabelStoreWriteError({
    reason: error instanceof Error ? error.message : String(error),
  });

export const runDatasetEval = (
  options: EvalCliOptions,
): Effect.Effect<void, LabelStoreWriteError, never> =>
  Effect.gen(function* () {
    const manifestPath = join(options.datasetDir, "manifest.csv");
    const manifestText = yield* Effect.tryPromise({
      try: () => readFile(manifestPath, "utf8"),
      catch: toWriteError,
    });
    const predictionsText = yield* Effect.tryPromise({
      try: () => readFile(options.predictionsPath, "utf8"),
      catch: toWriteError,
    });
    const manifest = parseManifestCsv(manifestText);
    const predictions = parsePredictionsCsv(predictionsText);
    const report = {
      truth: options.truth,
      groups: buildGroupedEval(manifest, predictions, options.truth),
    };

    const lines: Array<string> = [];
    for (const group of report.groups) {
      lines.push(`zone=${group.zone} split=${group.split}`);
      lines.push(
        `  model_vs_human ${formatMetricsLine("", group.modelVsHuman)} tp=${group.modelVsHuman.confusion.tp} fp=${group.modelVsHuman.confusion.fp} tn=${group.modelVsHuman.confusion.tn} fn=${group.modelVsHuman.confusion.fn}`,
      );
      lines.push(`  llm_vs_human ${formatMetricsLine("", group.llmVsHuman)}`);
      for (const row of group.thresholdAgreement) {
        lines.push(
          `  threshold ${row.threshold.toFixed(2)} count=${row.count} accuracy=${row.accuracy.toFixed(4)}`,
        );
      }
    }

    yield* Console.log(lines.join("\n"));

    const jsonPath = options.jsonOut ?? join(options.datasetDir, "eval.json");
    yield* Effect.tryPromise({
      try: () => writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
      catch: toWriteError,
    });
    yield* Console.log(`dataset eval json ${jsonPath}`);
  }).pipe(
    Effect.catchTag("LabelStoreWriteError", (error) =>
      Console.error(`dataset eval failed: ${error.reason}`),
    ),
  );

const readArg = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const index = args.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  return args[index + 1];
};

const parseTruth = (args: ReadonlyArray<string>): TruthMode => {
  const value = readArg(args, "--truth");
  return value === "human" ? "human" : "explicit";
};

const parseCli = (args: ReadonlyArray<string>): EvalCliOptions | undefined => {
  const datasetDir = readArg(args, "--dataset");
  const predictionsPath = readArg(args, "--predictions");
  if (datasetDir === undefined || predictionsPath === undefined) {
    return undefined;
  }
  return {
    datasetDir,
    predictionsPath,
    truth: parseTruth(args),
    jsonOut: readArg(args, "--json-out"),
  };
};

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const options = parseCli(process.argv.slice(2));
  if (options === undefined) {
    process.stderr.write(
      "usage: dataset:eval -- --dataset <dir> --predictions <file.csv> [--truth explicit|human]\n",
    );
    process.exitCode = 1;
  } else {
    runEntry(runDatasetEval(options));
  }
}
