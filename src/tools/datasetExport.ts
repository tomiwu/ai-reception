import { copyFile, link, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Console, Effect } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { buildManifestRows } from "../core/dataset/build.ts";
import { exportCropsForFrame, mergedLabelsForFrame } from "../core/dataset/frame.ts";
import type { FrameExportRecord } from "../core/dataset/frame.ts";
import { alertOutcomeByFrame, parseFeedbackJsonl } from "../core/dataset/feedback.ts";
import { formatManifestCsv } from "../core/dataset/manifestCsv.ts";
import { DEFAULT_BLOCK_MS, DEFAULT_SPLIT_SEED } from "../core/dataset/split.ts";
import { buildSummary } from "../core/dataset/summary.ts";
import type { ExportCropInput, ExportSelection } from "../core/dataset/types.ts";
import { utcDayKey } from "../core/utcDay.ts";
import type { Zone } from "../core/zones.ts";
import { runEntry } from "../entry.ts";
import { LabelStoreWriteError, labelStoreFs, readLabelDirectory } from "../label/LabelStore.ts";

export type ExportCliOptions = {
  readonly outDir: string;
  readonly fromDay: string | undefined;
  readonly toDay: string | undefined;
  readonly zones: ReadonlySet<Zone>;
  readonly humanOnly: boolean;
  readonly includeReused: boolean;
  readonly includeImplicitTrain: boolean;
  readonly includeImplicitVal: boolean;
  readonly seed: number;
  readonly blockMs: number;
};

const dayStartMs = (day: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match === null) {
    return undefined;
  }
  const year = match[1];
  const month = match[2];
  const dayNum = match[3];
  if (year === undefined || month === undefined || dayNum === undefined) {
    return undefined;
  }
  return Date.UTC(Number(year), Number(month) - 1, Number(dayNum));
};

const dayEndMs = (day: string): number | undefined => {
  const start = dayStartMs(day);
  if (start === undefined) {
    return undefined;
  }
  return start + 86_400_000 - 1;
};

const inDayRange = (
  day: string,
  fromDay: string | undefined,
  toDay: string | undefined,
): boolean => {
  if (fromDay !== undefined && day < fromDay) {
    return false;
  }
  if (toDay !== undefined && day > toDay) {
    return false;
  }
  return true;
};

const toWriteError = (error: unknown) =>
  new LabelStoreWriteError({
    reason: error instanceof Error ? error.message : String(error),
  });

const linkOrCopy = async (source: string, target: string) => {
  await mkdir(join(target, ".."), { recursive: true });
  try {
    await link(source, target);
  } catch {
    await copyFile(source, target);
  }
};

export const runDatasetExport = (
  options: ExportCliOptions,
): Effect.Effect<void, never, SettingsConfig> =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const dataDir = settings.dataDir ?? "./data";
    const minConfidence = settings.minConfidence ?? 0.5;
    const days = yield* readLabelDirectory(dataDir);
    const selection: ExportSelection = {
      zones: options.zones,
      fromAt: options.fromDay === undefined ? undefined : dayStartMs(options.fromDay),
      toAt: options.toDay === undefined ? undefined : dayEndMs(options.toDay),
      minConfidence,
      humanOnly: options.humanOnly,
      includeReused: options.includeReused,
      includeImplicitTrain: options.includeImplicitTrain,
      includeImplicitVal: options.includeImplicitVal,
    };

    const crops: Array<ExportCropInput> = [];
    for (const day of days) {
      if (!inDayRange(day.day, options.fromDay, options.toDay)) {
        continue;
      }
      if (day.frames === undefined || day.human === undefined) {
        continue;
      }
      const folder = join(dataDir, day.day);
      const feedbackText = yield* labelStoreFs.readText(join(folder, "feedback.jsonl"));
      const outcomes = alertOutcomeByFrame(parseFeedbackJsonl(feedbackText));
      for (const frame of day.frames) {
        const exportFrame: FrameExportRecord = {
          frameId: frame.frameId,
          at: frame.at,
          crops: frame.crops,
          llmLabels: frame.labels,
        };
        const merged = mergedLabelsForFrame(exportFrame, day.human);
        crops.push(...exportCropsForFrame(exportFrame, merged, outcomes.get(frame.frameId)));
      }
    }

    const manifestRows = buildManifestRows(crops, selection, options.seed, options.blockMs);
    const summary = buildSummary(manifestRows);
    yield* Effect.tryPromise({
      try: () => mkdir(options.outDir, { recursive: true }),
      catch: toWriteError,
    });

    for (const row of manifestRows) {
      const dayFolder = join(dataDir, utcDayKey(row.at));
      const source = join(dayFolder, "crops", `${row.frameId}-${row.zone}.jpg`);
      const target = join(options.outDir, row.path);
      yield* Effect.tryPromise({
        try: () => linkOrCopy(source, target),
        catch: toWriteError,
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning({
            event: "dataset_export_missing_crop",
            frameId: row.frameId,
            zone: row.zone,
          }),
        ),
      );
    }

    const manifestPath = join(options.outDir, "manifest.csv");
    const summaryPath = join(options.outDir, "summary.json");
    yield* Effect.tryPromise({
      try: async () => {
        await writeFile(manifestPath, formatManifestCsv(manifestRows), "utf8");
        await writeFile(
          summaryPath,
          `${JSON.stringify({ ...summary, seed: options.seed, blockMs: options.blockMs }, null, 2)}\n`,
          "utf8",
        );
      },
      catch: toWriteError,
    });

    yield* Console.log(
      `dataset export: rows ${manifestRows.length} out ${options.outDir} manifest ${manifestPath}`,
    );
  }).pipe(
    Effect.catchTag("LabelStoreWriteError", (error) =>
      Console.error(`dataset export failed: ${error.reason}`),
    ),
  );

const readArg = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const index = args.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  return args[index + 1];
};

const parseZones = (value: string | undefined): ReadonlySet<Zone> => {
  if (value === undefined) {
    return new Set(["guest", "staff"]);
  }
  const zones = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const set = new Set<Zone>();
  for (const zone of zones) {
    if (zone === "guest" || zone === "staff") {
      set.add(zone);
    }
  }
  return set.size === 0 ? new Set(["guest", "staff"]) : set;
};

const parseCli = (args: ReadonlyArray<string>): ExportCliOptions | undefined => {
  const outDir = readArg(args, "--out");
  if (outDir === undefined) {
    return undefined;
  }
  const seedText = readArg(args, "--seed");
  const seed = seedText === undefined ? DEFAULT_SPLIT_SEED : Number(seedText);
  const blockText = readArg(args, "--block-minutes");
  const blockMs = blockText === undefined ? DEFAULT_BLOCK_MS : Number(blockText) * 60 * 1_000;
  return {
    outDir,
    fromDay: readArg(args, "--from"),
    toDay: readArg(args, "--to"),
    zones: parseZones(readArg(args, "--zones")),
    humanOnly: args.includes("--human-only"),
    includeReused: args.includes("--include-reused"),
    includeImplicitTrain: !args.includes("--no-include-implicit"),
    includeImplicitVal: args.includes("--include-implicit"),
    seed: Number.isFinite(seed) ? seed : DEFAULT_SPLIT_SEED,
    blockMs: Number.isFinite(blockMs) ? blockMs : DEFAULT_BLOCK_MS,
  };
};

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const options = parseCli(process.argv.slice(2));
  if (options === undefined) {
    process.stderr.write(
      "usage: dataset:export -- --out <dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD]\n",
    );
    process.exitCode = 1;
  } else {
    runEntry(runDatasetExport(options));
  }
}
