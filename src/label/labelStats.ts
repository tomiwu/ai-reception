import { pathToFileURL } from "node:url";
import { Clock, Console, Effect } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { HumanStoredLabel } from "../core/labelMerge.ts";
import { runEntry } from "../entry.ts";
import { type LabelStoreFrameRecord, readLabelDirectory } from "./LabelStore.ts";

const DAY_MS = 86_400_000;

const personsBucket = (count: number): string => (count >= 2 ? "2+" : String(count));

const filterStats = (
  frames: ReadonlyArray<LabelStoreFrameRecord>,
  now: number,
): {
  readonly llmCalls24h: number;
  readonly skipEmpty: number;
  readonly periodicSamples: number;
} => {
  let llmCalls24h = 0;
  let skipEmpty = 0;
  let periodicSamples = 0;
  for (const row of frames) {
    if (row.filter?.decision === "skip_empty") {
      skipEmpty += 1;
    }
    if (row.filter?.periodicSample === true) {
      periodicSamples += 1;
    }
    if (row.at < now - DAY_MS) {
      continue;
    }
    const realLlm = row.labels.some(
      (label) => label.reused === false && (label.source === undefined || label.source === "llm"),
    );
    if (realLlm) {
      llmCalls24h += 1;
    }
  }
  return { llmCalls24h, skipEmpty, periodicSamples };
};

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
    if (day.frames === undefined || day.human === undefined) {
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
    lines.push(`  size_bytes ${day.bytes}`);
    for (const [key, count] of countLabels(day.frames)) {
      lines.push(`  label ${key} count ${count}`);
    }
    allFrames.push(...day.frames);
  }
  const totals = filterStats(allFrames, now);
  lines.push(`llm_calls_24h ${totals.llmCalls24h}`);
  lines.push(`skip_empty_frames ${totals.skipEmpty}`);
  lines.push(`periodic_samples ${totals.periodicSamples}`);
  lines.push(`total_size_bytes ${totalBytes}`);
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
