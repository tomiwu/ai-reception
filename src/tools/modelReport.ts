import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Clock, Console, Effect } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { buildShadowReport, overallAgreementRate } from "../core/shadowMetrics.ts";
import { formatShadowTable, shadowReportJson, shadowSummaryLine } from "../core/shadowReport.ts";
import { utcDayKey, utcDayStart } from "../core/utcDay.ts";
import { runEntry } from "../entry.ts";
import { readShadowRecords, ShadowStoreWriteError } from "../label/ShadowStore.ts";
import { isDirectRun, readArg } from "./cli.ts";

export type ModelReportCliOptions = {
  readonly dataDir: string;
  readonly fromDay: string | undefined;
  readonly toDay: string | undefined;
  readonly write: boolean;
};

export const runModelReport = (
  options: ModelReportCliOptions,
): Effect.Effect<void, ShadowStoreWriteError> =>
  Effect.gen(function* () {
    const records = yield* readShadowRecords(options.dataDir, options.fromDay, options.toDay);
    const report = buildShadowReport(records);
    const agreement = overallAgreementRate(records);
    yield* Console.log(`${shadowSummaryLine(report, agreement)}\n${formatShadowTable(report)}`);
    yield* Console.log(JSON.stringify(shadowReportJson(report)));
    if (options.write) {
      const now = yield* Clock.currentTimeMillis;
      const day = utcDayKey(now);
      const dir = join(options.dataDir, "reports");
      yield* Effect.tryPromise({
        try: () => mkdir(dir, { recursive: true }),
        catch: () => new Error("report_dir_failed"),
      }).pipe(Effect.mapError((error) => new ShadowStoreWriteError({ reason: error.message })));
      yield* Effect.tryPromise({
        try: () =>
          writeFile(
            join(dir, `shadow-${day}.json`),
            `${JSON.stringify(shadowReportJson(report), null, 2)}\n`,
          ),
        catch: () => new Error("report_write_failed"),
      }).pipe(Effect.mapError((error) => new ShadowStoreWriteError({ reason: error.message })));
      yield* Console.log(`shadow report ${join(dir, `shadow-${day}.json`)}`);
    }
  });

const dayArg = (flag: "--from" | "--to", value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  return utcDayStart(value) === undefined ? `bad ${flag} date` : undefined;
};

export const parseModelReportArgs = (
  args: ReadonlyArray<string>,
): ModelReportCliOptions | string => {
  const dataDir = readArg(args, "--data");
  if (dataDir === undefined) {
    return "missing --data <dir>";
  }
  const fromDay = readArg(args, "--from");
  const toDay = readArg(args, "--to");
  const fromError = dayArg("--from", fromDay);
  if (fromError !== undefined) {
    return fromError;
  }
  const toError = dayArg("--to", toDay);
  if (toError !== undefined) {
    return toError;
  }
  return {
    dataDir,
    fromDay,
    toDay,
    write: args.includes("--write"),
  };
};

export const modelReportFromSettings = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const now = yield* Clock.currentTimeMillis;
  const day = utcDayKey(now);
  const records = yield* readShadowRecords(settings.dataDir ?? "./data", day, day);
  const report = buildShadowReport(records);
  return shadowReportJson(report);
});

const fail = (text: string) => {
  process.stderr.write(`${text}\n`);
  process.exitCode = 1;
};

if (isDirectRun(import.meta.url)) {
  const parsed = parseModelReportArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    fail(
      `model-report: ${parsed}\nusage: model-report -- --data <dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--write]`,
    );
  } else {
    runEntry(
      runModelReport(parsed).pipe(
        Effect.catchTag("ShadowStoreWriteError", (error) =>
          Effect.sync(() => fail(`model-report failed: ${error.reason}`)),
        ),
      ),
    );
  }
}
