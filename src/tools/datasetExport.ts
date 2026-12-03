import { copyFile, link, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Console, Effect } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { buildManifestRows, exportFileName } from "../core/dataset/build.ts";
import { alertFeedbackByFrame, falseAlarmFrameIds } from "../core/dataset/feedback.ts";
import { exportCropsForFrame } from "../core/dataset/frame.ts";
import { formatManifestCsv } from "../core/dataset/manifestCsv.ts";
import { DEFAULT_BLOCK_MS, DEFAULT_SPLIT_SEED } from "../core/dataset/split.ts";
import { buildSummary } from "../core/dataset/summary.ts";
import type {
  ExportClassScheme,
  ExportCropInput,
  ExportSelection,
  ManifestRow,
} from "../core/dataset/types.ts";
import { utcDayKey, utcDayStart } from "../core/utcDay.ts";
import type { Zone } from "../core/zones.ts";
import { LabelStoreWriteError, labelStoreFs, readLabelDirectory } from "../label/LabelStore.ts";
import { isDirectRun, readArg, runTool } from "./cli.ts";

export type ExportCliOptions = {
  readonly outDir: string;
  readonly seed: number;
  readonly blockMs: number;
  readonly classScheme: ExportClassScheme;
  readonly selection: Omit<ExportSelection, "minConfidence">;
};

const DAY_MS = 86_400_000;

const toWriteError = (error: unknown) =>
  new LabelStoreWriteError({ reason: error instanceof Error ? error.message : String(error) });

// A hard link when the data set is on the same disk, else a copy.
const linkOrCopy = async (source: string, target: string) => {
  await mkdir(dirname(target), { recursive: true });
  try {
    await link(source, target);
  } catch {
    await copyFile(source, target);
  }
};

// Old files from an earlier export with another seed would put one crop in two splits.
const requireEmptyDir = (dir: string) =>
  Effect.promise(() => readdir(dir).catch((): ReadonlyArray<string> => [])).pipe(
    Effect.filterOrFail(
      (names) => names.length === 0,
      () => new LabelStoreWriteError({ reason: `out folder is not empty: ${dir}` }),
    ),
  );

const readCrops = (dataDir: string) =>
  Effect.gen(function* () {
    const crops: Array<ExportCropInput> = [];
    for (const day of yield* readLabelDirectory(dataDir)) {
      if (day.frames === undefined || day.human === undefined) {
        yield* Effect.logWarning({ event: "dataset_export_bad_day", day: day.day });
        continue;
      }
      const feedback = yield* labelStoreFs.readText(join(dataDir, day.day, "feedback.jsonl"));
      const alerts = alertFeedbackByFrame(feedback);
      const falseAlarms = falseAlarmFrameIds(feedback);
      for (const frame of day.frames) {
        crops.push(
          ...exportCropsForFrame(frame, day.human, alerts.get(frame.frameId), falseAlarms),
        );
      }
    }
    return crops;
  });

export const runDatasetExport = (
  options: ExportCliOptions,
): Effect.Effect<void, LabelStoreWriteError, SettingsConfig> =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const dataDir = settings.dataDir ?? "./data";
    const selection = { ...options.selection, minConfidence: settings.minConfidence ?? 0.5 };
    yield* requireEmptyDir(options.outDir);
    const crops = yield* readCrops(dataDir);

    const rows: Array<ManifestRow> = [];
    for (const row of buildManifestRows(
      crops,
      selection,
      options.seed,
      options.blockMs,
      options.classScheme,
    )) {
      const source = join(
        dataDir,
        utcDayKey(row.at),
        "crops",
        exportFileName(row.frameId, row.zone),
      );
      const copied = yield* Effect.tryPromise({
        try: () => linkOrCopy(source, join(options.outDir, row.path)),
        catch: toWriteError,
      }).pipe(
        Effect.as(true),
        Effect.catch(() =>
          Effect.logWarning({
            event: "dataset_export_missing_crop",
            frameId: row.frameId,
            zone: row.zone,
          }).pipe(Effect.as(false)),
        ),
      );
      if (copied) {
        rows.push(row);
      }
    }

    const summary = { ...buildSummary(rows), seed: options.seed, blockMs: options.blockMs };
    yield* labelStoreFs.writeText(join(options.outDir, "manifest.csv"), formatManifestCsv(rows));
    yield* labelStoreFs.writeText(
      join(options.outDir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    yield* Console.log(`dataset export: rows ${rows.length} out ${options.outDir}`);
  });

const ALL_ZONES: ReadonlySet<Zone> = new Set(["guest", "staff"]);

const parseZones = (text: string): ReadonlySet<Zone> | undefined => {
  const zones = new Set<Zone>();
  for (const part of text.split(",")) {
    const zone = part.trim();
    if (zone !== "guest" && zone !== "staff") {
      return undefined;
    }
    zones.add(zone);
  }
  return zones;
};

const positive = (text: string): number | undefined => {
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

const integer = (text: string): number | undefined => {
  const value = Number(text);
  return text.trim().length > 0 && Number.isSafeInteger(value) ? value : undefined;
};

const COUNT_CLASS_ARG = "0,1,2+";

const parseClassScheme = (text: string): ExportClassScheme | undefined =>
  text.replace(/\s/g, "") === COUNT_CLASS_ARG ? "count" : undefined;

// Gives the options, or the error text for a missing or bad argument.
export const parseExportArgs = (args: ReadonlyArray<string>): ExportCliOptions | string => {
  const errors: Array<string> = [];
  const optional = <A>(name: string, parse: (text: string) => A | undefined): A | undefined => {
    const text = readArg(args, name);
    const value = text === undefined ? undefined : parse(text);
    if (text !== undefined && value === undefined) {
      errors.push(`bad value for ${name}: ${text}`);
    }
    return value;
  };
  const outDir = readArg(args, "--out");
  if (outDir === undefined) {
    errors.push("missing --out <dir>");
  }
  const fromAt = optional("--from", utcDayStart);
  const toDayStart = optional("--to", utcDayStart);
  const seed = optional("--seed", integer) ?? DEFAULT_SPLIT_SEED;
  const blockMinutes = optional("--block-minutes", positive);
  const zones = optional("--zones", parseZones) ?? ALL_ZONES;
  const classesText = readArg(args, "--classes");
  const classScheme = classesText === undefined ? "binary" : parseClassScheme(classesText);
  if (classesText !== undefined && classScheme === undefined) {
    errors.push(`bad value for --classes: ${classesText}`);
  }
  if (outDir === undefined || errors.length > 0) {
    return errors.join("\n");
  }
  return {
    outDir,
    seed,
    blockMs: blockMinutes === undefined ? DEFAULT_BLOCK_MS : blockMinutes * 60_000,
    classScheme: classScheme ?? "binary",
    selection: {
      zones,
      fromAt,
      toAt: toDayStart === undefined ? undefined : toDayStart + DAY_MS - 1,
      humanOnly: args.includes("--human-only"),
      includeReused: args.includes("--include-reused"),
      includeImplicitTrain: args.includes("--include-implicit"),
      includeImplicitVal: args.includes("--include-implicit"),
    },
  };
};

if (isDirectRun(import.meta.url)) {
  runTool(
    "dataset:export",
    "dataset:export -- --out <dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--zones guest,staff] [--classes 0,1,2+] [--human-only] [--include-reused] [--include-implicit | --no-include-implicit] [--seed <int>] [--block-minutes <n>]",
    parseExportArgs(process.argv.slice(2)),
    runDatasetExport,
  );
}
