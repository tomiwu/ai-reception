import { pathToFileURL } from "node:url";
import { Clock, Console, Effect } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { StoredFeedback } from "../core/feedback.ts";
import type { HumanStoredLabel } from "../core/labelMerge.ts";
import { runEntry } from "../entry.ts";
import { type LabelStoreFrameRecord, readLabelDirectory } from "./LabelStore.ts";

const DAY_MS = 86_400_000;

const personsBucket = (count: number): string => (count >= 2 ? "2+" : String(count));

const isRealLlmCall = (row: LabelStoreFrameRecord): boolean =>
  row.labels.some((label) => !label.reused && label.source !== "person_filter");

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

const feedbackCounts = (
  feedback: ReadonlyArray<StoredFeedback>,
): {
  readonly byAction: ReadonlyArray<readonly [string, number]>;
  readonly byChannel: ReadonlyArray<readonly [string, number]>;
  readonly byOutcome: ReadonlyArray<readonly [string, number]>;
  readonly medianStaffArrivalSeconds: number | undefined;
} => {
  const action = new Map<string, number>();
  const channel = new Map<string, number>();
  const outcome = new Map<string, number>();
  const arrivals: Array<number> = [];
  for (const row of feedback) {
    action.set(row.action, (action.get(row.action) ?? 0) + 1);
    channel.set(row.channel, (channel.get(row.channel) ?? 0) + 1);
    if (row.outcome !== undefined) {
      outcome.set(row.outcome, (outcome.get(row.outcome) ?? 0) + 1);
    }
    if (row.staffArrivalSeconds !== undefined) {
      arrivals.push(row.staffArrivalSeconds);
    }
  }
  arrivals.sort((left, right) => left - right);
  const median = (() => {
    if (arrivals.length === 0) {
      return undefined;
    }
    if (arrivals.length % 2 === 1) {
      return arrivals[(arrivals.length - 1) / 2];
    }
    const mid = arrivals.length / 2;
    const lower = arrivals[mid - 1];
    const upper = arrivals[mid];
    return lower === undefined || upper === undefined ? undefined : (lower + upper) / 2;
  })();
  return {
    byAction: [...action.entries()].sort(([left], [right]) => left.localeCompare(right)),
    byChannel: [...channel.entries()].sort(([left], [right]) => left.localeCompare(right)),
    byOutcome: [...outcome.entries()].sort(([left], [right]) => left.localeCompare(right)),
    medianStaffArrivalSeconds: median,
  };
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
    const feedback = feedbackCounts(day.feedback);
    lines.push(`day ${day.day}`);
    lines.push(`  frames ${day.frames.length}`);
    lines.push(`  crops guest ${cropCount(day.frames, "guest")}`);
    lines.push(`  crops staff ${cropCount(day.frames, "staff")}`);
    lines.push(`  human correct ${verdicts.correct} wrong ${verdicts.wrong}`);
    for (const [key, count] of feedback.byAction) {
      lines.push(`  feedback action ${key} count ${count}`);
    }
    for (const [key, count] of feedback.byChannel) {
      lines.push(`  feedback channel ${key} count ${count}`);
    }
    for (const [key, count] of feedback.byOutcome) {
      lines.push(`  feedback outcome ${key} count ${count}`);
    }
    if (feedback.medianStaffArrivalSeconds !== undefined) {
      lines.push(`  feedback median_staff_arrival_seconds ${feedback.medianStaffArrivalSeconds}`);
    }
    lines.push(`  size_bytes ${day.bytes}`);
    for (const [key, count] of countLabels(day.frames)) {
      lines.push(`  label ${key} count ${count}`);
    }
    allFrames.push(...day.frames);
  }
  const count = (test: (row: LabelStoreFrameRecord) => boolean) => allFrames.filter(test).length;
  lines.push(`llm_calls_24h ${count((row) => row.at >= now - DAY_MS && isRealLlmCall(row))}`);
  lines.push(`skip_empty_frames ${count((row) => row.filter?.decision === "skip_empty")}`);
  lines.push(`periodic_samples ${count((row) => row.filter?.periodicSample === true)}`);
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
