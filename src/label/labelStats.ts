import { pathToFileURL } from "node:url";
import { Clock, Console, Effect } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { StoredFeedback } from "../core/feedback.ts";
import type { HumanStoredLabel } from "../core/labelMerge.ts";
import { runEntry } from "../entry.ts";
import { buildShadowReport, overallAgreementRate } from "../core/shadowMetrics.ts";
import { shadowSummaryLine } from "../core/shadowReport.ts";
import { type LabelStoreFrameRecord, readLabelDirectory } from "./LabelStore.ts";
import { readShadowRecords } from "./ShadowStore.ts";

const DAY_MS = 86_400_000;

const personsBucket = (count: number): string => (count >= 2 ? "2+" : String(count));

const isRealLlmCall = (row: LabelStoreFrameRecord): boolean =>
  row.labels.some(
    (label) => !label.reused && label.source !== "person_filter" && label.source !== "local",
  );

const countLabels = (
  frames: ReadonlyArray<LabelStoreFrameRecord>,
): ReadonlyArray<readonly [string, number]> => {
  const counts = new Map<string, number>();
  for (const row of frames) {
    for (const label of row.labels) {
      const key = `${label.zone}:persons=${personsBucket(label.persons)}:reused=${label.reused}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort(([left], [right]) => left.localeCompare(right));
};

const cropCount = (frames: ReadonlyArray<LabelStoreFrameRecord>, zone: "guest" | "staff"): number =>
  frames.filter((row) => row.crops[zone] !== undefined).length;

// Feedback counts by action, channel and outcome, as sorted output lines.
const feedbackLines = (feedback: ReadonlyArray<StoredFeedback>): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const row of feedback) {
    const keys = [`action ${row.action}`, `channel ${row.channel}`];
    for (const key of row.outcome === undefined ? keys : [...keys, `outcome ${row.outcome}`]) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const lines = [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, count]) => `  feedback ${key} count ${count}`);
  const arrivals = feedback
    .flatMap((row) => (row.staffArrivalSeconds === undefined ? [] : [row.staffArrivalSeconds]))
    .sort((left, right) => left - right);
  if (arrivals.length === 0) {
    return lines;
  }
  const middle = Math.floor(arrivals.length / 2);
  const median =
    arrivals.length % 2 === 1
      ? (arrivals[middle] ?? 0)
      : ((arrivals[middle - 1] ?? 0) + (arrivals[middle] ?? 0)) / 2;
  return [...lines, `  feedback median_staff_arrival_seconds ${median}`];
};

const verdictCounts = (
  human: ReadonlyArray<HumanStoredLabel>,
): { correct: number; wrong: number } => {
  let correct = 0;
  let wrong = 0;
  for (const label of human) {
    if (label.verdict === "correct") {
      correct += 1;
    } else {
      wrong += 1;
    }
  }
  return { correct, wrong };
};

export const printLabelStats = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const now = yield* Clock.currentTimeMillis;
  const dataDir = settings.dataDir ?? "./data";
  const days = yield* readLabelDirectory(dataDir);
  let totalBytes = 0;
  const lines: Array<string> = [];
  const allFrames: Array<LabelStoreFrameRecord> = [];

  for (const day of days) {
    totalBytes += day.bytes;
    if (day.frames === undefined || day.human === undefined || day.feedback === undefined) {
      lines.push(`day ${day.day} unreadable`);
      lines.push(`  size_bytes ${day.bytes}`);
      continue;
    }
    const verdicts = verdictCounts(day.human);
    lines.push(`day ${day.day}`);
    lines.push(`  frames ${day.frames.length}`);
    lines.push(`  crops guest ${cropCount(day.frames, "guest")}`);
    lines.push(`  crops staff ${cropCount(day.frames, "staff")}`);
    lines.push(`  human correct ${verdicts.correct} wrong ${verdicts.wrong}`);
    lines.push(...feedbackLines(day.feedback));
    lines.push(`  size_bytes ${day.bytes}`);
    for (const [key, count] of countLabels(day.frames)) {
      lines.push(`  label ${key} count ${count}`);
    }
    allFrames.push(...day.frames);
  }
  const count = (test: (row: LabelStoreFrameRecord) => boolean) => allFrames.filter(test).length;
  lines.push(`llm_calls_24h ${count((row) => row.at >= now - DAY_MS && isRealLlmCall(row))}`);
  lines.push(
    `alert_gemini_calls_24h ${count((row) => row.at >= now - DAY_MS && row.gate.reason === "alert_confirm")}`,
  );
  lines.push(`skip_empty_frames ${count((row) => row.filter?.decision === "skip_empty")}`);
  lines.push(`periodic_samples ${count((row) => row.filter?.periodicSample === true)}`);
  lines.push(`total_size_bytes ${totalBytes}`);
  const shadowRows = yield* readShadowRecords(dataDir).pipe(
    Effect.catchTag("ShadowStoreWriteError", () => Effect.succeed([])),
  );
  if (shadowRows.length > 0) {
    const report = buildShadowReport(shadowRows);
    lines.push(shadowSummaryLine(report, overallAgreementRate(shadowRows)));
  }
  yield* Console.log(lines.join("\n"));
}).pipe(
  Effect.catchTag("LabelStoreWriteError", (error) =>
    Console.error(`label stats failed: ${error.reason}`),
  ),
);

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runEntry(printLabelStats);
}
