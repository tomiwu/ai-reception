import type { EvaluationRating, EvaluationTruth } from "./evaluationRating.ts";
import type { EvaluationRecord } from "./evaluationRecord.ts";
import {
  decision1Triplet,
  flashLiteTriplet,
  type EvaluatorTriplet,
  yoloxTriplet,
} from "./evaluationView.ts";

const DAY_MS = 86_400_000;

export type ScoreboardWindowId = "day" | "week" | "all";

export type ScoreboardMetrics = {
  readonly empty: boolean;
  readonly ratedRows: number;
  readonly accuracy: number | null;
  readonly missedWaitingGuests: number;
  readonly falseAlerts: number;
  readonly latencyP50Ms: number | null;
  readonly latencyP95Ms: number | null;
  readonly callsPerDay: number | null;
  readonly costPerDayUsd: number | null;
};

export type ScoreboardGroup = {
  readonly id: string;
  readonly label: string;
  readonly metrics: ScoreboardMetrics;
};

export type ScoreboardWindow = {
  readonly window: ScoreboardWindowId;
  readonly empty: boolean;
  readonly byEvaluator: ReadonlyArray<ScoreboardGroup>;
  readonly byVersion: ReadonlyArray<ScoreboardGroup>;
};

export type EvaluationScoreboard = {
  readonly windows: ReadonlyArray<ScoreboardWindow>;
};

export type EvaluatorId = "yolox" | "flash_lite" | "decision1";

const windowStart = (window: ScoreboardWindowId, now: number): number | undefined => {
  if (window === "day") {
    return now - DAY_MS;
  }
  if (window === "week") {
    return now - 7 * DAY_MS;
  }
  return undefined;
};

export const filterRatedRowsInWindow = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  window: ScoreboardWindowId,
  now: number,
): ReadonlyArray<EvaluationRecord> => {
  const from = windowStart(window, now);
  return rows.filter((row) => {
    if (ratings.get(row.frameId) === undefined) {
      return false;
    }
    if (from !== undefined && row.at < from) {
      return false;
    }
    return row.at <= now;
  });
};

const percentile = (values: ReadonlyArray<number>, p: number): number | null => {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index] ?? null;
};

const tripletMatchesTruth = (
  triplet: EvaluatorTriplet,
  truth: EvaluationTruth,
): boolean | undefined => {
  if (triplet.waitingGuest === undefined || triplet.staffPresent === undefined) {
    return undefined;
  }
  return triplet.waitingGuest === truth.waitingGuest && triplet.staffPresent === truth.staffPresent;
};

const wouldAlert = (triplet: EvaluatorTriplet): boolean | undefined => {
  if (triplet.waitingGuest === undefined || triplet.staffPresent === undefined) {
    return undefined;
  }
  return triplet.waitingGuest && !triplet.staffPresent;
};

const humanWouldAlert = (truth: EvaluationTruth): boolean =>
  truth.waitingGuest && !truth.staffPresent;

const tripletFor = (record: EvaluationRecord, evaluator: EvaluatorId): EvaluatorTriplet => {
  if (evaluator === "yolox") {
    return yoloxTriplet(record.yolox);
  }
  if (evaluator === "flash_lite") {
    return flashLiteTriplet(record.flashLite);
  }
  return decision1Triplet(record.decision1);
};

const latencyAndCost = (
  record: EvaluationRecord,
  evaluator: EvaluatorId,
): { readonly latencyMs?: number; readonly costUsd?: number } => {
  const entry =
    evaluator === "yolox"
      ? record.yolox
      : evaluator === "flash_lite"
        ? record.flashLite
        : record.decision1;
  if (entry.status !== "ok") {
    return {};
  }
  return { latencyMs: entry.latencyMs, costUsd: entry.costUsdEstimate };
};

const windowDays = (
  window: ScoreboardWindowId,
  rows: ReadonlyArray<EvaluationRecord>,
  _now: number,
): number => {
  if (window === "day") {
    return 1;
  }
  if (window === "week") {
    return 7;
  }
  if (rows.length === 0) {
    return 1;
  }
  const minAt = Math.min(...rows.map((row) => row.at));
  const maxAt = Math.max(...rows.map((row) => row.at));
  return Math.max(1, (maxAt - minAt) / DAY_MS + 1);
};

const emptyMetrics = (): ScoreboardMetrics => ({
  empty: true,
  ratedRows: 0,
  accuracy: null,
  missedWaitingGuests: 0,
  falseAlerts: 0,
  latencyP50Ms: null,
  latencyP95Ms: null,
  callsPerDay: null,
  costPerDayUsd: null,
});

export const scoreboardMetricsForEvaluator = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  evaluator: EvaluatorId,
  now: number,
  window: ScoreboardWindowId,
): ScoreboardMetrics => {
  if (rows.length === 0) {
    return emptyMetrics();
  }
  let correct = 0;
  let scorable = 0;
  let missedWaitingGuests = 0;
  let falseAlerts = 0;
  const latencies: number[] = [];
  let totalCost = 0;
  let calls = 0;

  for (const row of rows) {
    const truth = ratings.get(row.frameId)?.truth;
    if (truth === undefined) {
      continue;
    }
    const triplet = tripletFor(row, evaluator);
    const matches = tripletMatchesTruth(triplet, truth);
    if (matches !== undefined) {
      scorable += 1;
      if (matches) {
        correct += 1;
      }
    }
    if (truth.waitingGuest && triplet.waitingGuest === false) {
      missedWaitingGuests += 1;
    }
    const alert = wouldAlert(triplet);
    if (alert === true && !humanWouldAlert(truth)) {
      falseAlerts += 1;
    }
    const timing = latencyAndCost(row, evaluator);
    if (timing.latencyMs !== undefined) {
      latencies.push(timing.latencyMs);
      calls += 1;
      totalCost += timing.costUsd ?? 0;
    }
  }

  if (scorable === 0) {
    return emptyMetrics();
  }

  const days = windowDays(window, rows, now);
  return {
    empty: false,
    ratedRows: rows.length,
    accuracy: correct / scorable,
    missedWaitingGuests,
    falseAlerts,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    callsPerDay: calls / days,
    costPerDayUsd: totalCost / days,
  };
};

const evaluatorGroups: ReadonlyArray<{ readonly id: EvaluatorId; readonly label: string }> = [
  { id: "yolox", label: "YOLOX" },
  { id: "flash_lite", label: "Flash-Lite" },
  { id: "decision1", label: "Decision 1" },
];

const versionKeyForRow = (record: EvaluationRecord, evaluator: EvaluatorId): string | undefined => {
  if (evaluator === "yolox" && record.yolox.status === "ok") {
    return `model:${record.yolox.modelId}`;
  }
  if (evaluator === "flash_lite" && record.flashLite.status === "ok") {
    return `prompt:${record.flashLite.promptVersionId}`;
  }
  if (evaluator === "decision1" && record.decision1.status === "ok") {
    return `questions:${record.decision1.questionListVersionId}`;
  }
  return undefined;
};

const versionLabel = (key: string): string => {
  const [kind, value] = key.split(":", 2);
  if (kind === "model") {
    return `Model ${value ?? key}`;
  }
  if (kind === "prompt") {
    return `Prompt ${value ?? key}`;
  }
  if (kind === "questions") {
    return `Questions ${value ?? key}`;
  }
  return key;
};

const metricsForVersion = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  versionKey: string,
  evaluator: EvaluatorId,
  now: number,
  window: ScoreboardWindowId,
): ScoreboardMetrics => {
  const versionRows = rows.filter((row) => versionKeyForRow(row, evaluator) === versionKey);
  return scoreboardMetricsForEvaluator(versionRows, ratings, evaluator, now, window);
};

const buildWindow = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  window: ScoreboardWindowId,
  now: number,
): ScoreboardWindow => {
  const windowRows = filterRatedRowsInWindow(rows, ratings, window, now);
  const byEvaluator = evaluatorGroups.map((group) => ({
    id: group.id,
    label: group.label,
    metrics: scoreboardMetricsForEvaluator(windowRows, ratings, group.id, now, window),
  }));
  const versionKeys = new Set<string>();
  for (const row of windowRows) {
    for (const group of evaluatorGroups) {
      const key = versionKeyForRow(row, group.id);
      if (key !== undefined) {
        versionKeys.add(key);
      }
    }
  }
  const byVersion = [...versionKeys].sort().map((key) => {
    const evaluator: EvaluatorId = key.startsWith("prompt:")
      ? "flash_lite"
      : key.startsWith("questions:")
        ? "decision1"
        : "yolox";
    return {
      id: key,
      label: versionLabel(key),
      metrics: metricsForVersion(windowRows, ratings, key, evaluator, now, window),
    };
  });
  return {
    window,
    empty: windowRows.length === 0,
    byEvaluator,
    byVersion,
  };
};

export const buildEvaluationScoreboard = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  now: number,
): EvaluationScoreboard => ({
  windows: (["day", "week", "all"] as const).map((window) =>
    buildWindow(rows, ratings, window, now),
  ),
});
