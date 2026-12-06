import type { EvaluationRating, EvaluationTruth } from "./evaluationRating.ts";
import type { EvaluationRecord } from "./evaluationRecord.ts";
import {
  decision1Triplet,
  type EvaluatorTriplet,
  flashLiteTriplet,
  tripletMatchesTruth,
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

type EvaluatorEntry =
  | EvaluationRecord["yolox"]
  | EvaluationRecord["flashLite"]
  | EvaluationRecord["decision1"];

type Evaluator = {
  readonly id: string;
  readonly label: string;
  readonly versionKind: string;
  readonly versionLabel: string;
  readonly entry: (record: EvaluationRecord) => EvaluatorEntry;
  readonly triplet: (record: EvaluationRecord) => EvaluatorTriplet;
  readonly version: (record: EvaluationRecord) => string | undefined;
};

const EVALUATORS: ReadonlyArray<Evaluator> = [
  {
    id: "yolox",
    label: "YOLOX",
    versionKind: "model",
    versionLabel: "Model",
    entry: (record) => record.yolox,
    triplet: (record) => yoloxTriplet(record.yolox),
    version: (record) => (record.yolox.status === "ok" ? record.yolox.modelId : undefined),
  },
  {
    id: "flash_lite",
    label: "Flash-Lite",
    versionKind: "prompt",
    versionLabel: "Prompt",
    entry: (record) => record.flashLite,
    triplet: (record) => flashLiteTriplet(record.flashLite),
    version: (record) =>
      record.flashLite.status === "ok" ? record.flashLite.promptVersionId : undefined,
  },
  {
    id: "decision1",
    label: "Decision 1",
    versionKind: "questions",
    versionLabel: "Questions",
    entry: (record) => record.decision1,
    triplet: (record) => decision1Triplet(record.decision1),
    version: (record) =>
      record.decision1.status === "ok" ? record.decision1.questionListVersionId : undefined,
  },
];

const EMPTY_METRICS: ScoreboardMetrics = {
  empty: true,
  ratedRows: 0,
  accuracy: null,
  missedWaitingGuests: 0,
  falseAlerts: 0,
  latencyP50Ms: null,
  latencyP95Ms: null,
  callsPerDay: null,
  costPerDayUsd: null,
};

// Same rule as the live confirmer: a waiting guest and no staff.
const wouldAlert = (triplet: EvaluatorTriplet | EvaluationTruth): boolean =>
  triplet.waitingGuest === true && triplet.staffPresent === false;

const percentile = (sorted: ReadonlyArray<number>, p: number): number | null =>
  sorted[Math.ceil((p / 100) * sorted.length) - 1] ?? null;

const windowStart = (window: ScoreboardWindowId, now: number): number =>
  window === "day" ? now - DAY_MS : window === "week" ? now - 7 * DAY_MS : -Infinity;

// The "all" window divides by the time span of its rows, with a minimum of one day.
const windowDays = (window: ScoreboardWindowId, rows: ReadonlyArray<EvaluationRecord>): number => {
  if (window === "day") {
    return 1;
  }
  if (window === "week") {
    return 7;
  }
  const times = rows.map((row) => row.at);
  return Math.max(1, (Math.max(...times) - Math.min(...times)) / DAY_MS + 1);
};

const metricsFor = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  evaluator: Evaluator,
  window: ScoreboardWindowId,
): ScoreboardMetrics => {
  let correct = 0;
  let scorable = 0;
  let missedWaitingGuests = 0;
  let falseAlerts = 0;
  let totalCost = 0;
  const latencies: number[] = [];

  for (const row of rows) {
    const truth = ratings.get(row.frameId)?.truth;
    if (truth === undefined) {
      continue;
    }
    const triplet = evaluator.triplet(row);
    const matches = tripletMatchesTruth(triplet, truth);
    if (matches !== undefined) {
      scorable += 1;
      correct += matches ? 1 : 0;
    }
    if (truth.waitingGuest && triplet.waitingGuest === false) {
      missedWaitingGuests += 1;
    }
    if (wouldAlert(triplet) && !wouldAlert(truth)) {
      falseAlerts += 1;
    }
    const entry = evaluator.entry(row);
    if (entry.status === "ok") {
      latencies.push(entry.latencyMs);
      totalCost += entry.costUsdEstimate;
    }
  }

  if (scorable === 0) {
    return EMPTY_METRICS;
  }
  const sorted = latencies.sort((left, right) => left - right);
  const days = windowDays(window, rows);
  return {
    empty: false,
    ratedRows: rows.length,
    accuracy: correct / scorable,
    missedWaitingGuests,
    falseAlerts,
    latencyP50Ms: percentile(sorted, 50),
    latencyP95Ms: percentile(sorted, 95),
    callsPerDay: latencies.length / days,
    costPerDayUsd: totalCost / days,
  };
};

const versionGroups = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  evaluator: Evaluator,
  window: ScoreboardWindowId,
): ReadonlyArray<ScoreboardGroup> => {
  const versions = new Set<string>();
  for (const row of rows) {
    const version = evaluator.version(row);
    if (version !== undefined) {
      versions.add(version);
    }
  }
  return [...versions].map((version) => ({
    id: `${evaluator.versionKind}:${version}`,
    label: `${evaluator.versionLabel} ${version}`,
    metrics: metricsFor(
      rows.filter((row) => evaluator.version(row) === version),
      ratings,
      evaluator,
      window,
    ),
  }));
};

const buildWindow = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  window: ScoreboardWindowId,
  now: number,
): ScoreboardWindow => {
  const from = windowStart(window, now);
  const windowRows = rows.filter(
    (row) => ratings.has(row.frameId) && row.at >= from && row.at <= now,
  );
  return {
    window,
    empty: windowRows.length === 0,
    byEvaluator: EVALUATORS.map((evaluator) => ({
      id: evaluator.id,
      label: evaluator.label,
      metrics: metricsFor(windowRows, ratings, evaluator, window),
    })),
    byVersion: EVALUATORS.flatMap((evaluator) =>
      versionGroups(windowRows, ratings, evaluator, window),
    ).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  };
};

// Scores each evaluator, and each model, prompt or question version, against human truth.
// Only rows with a human rating count. A group with no scorable row is empty, with no score.
export const buildEvaluationScoreboard = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  now: number,
): EvaluationScoreboard => ({
  windows: (["day", "week", "all"] as const).map((window) =>
    buildWindow(rows, ratings, window, now),
  ),
});

export type ComparedEvaluatorId = "flash_lite" | "decision1";

// Scores one evaluator on the given rows against human truth. For replay comparison.
export const evaluationMetricsForEvaluator = (
  evaluatorId: ComparedEvaluatorId,
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
): ScoreboardMetrics => {
  const evaluator = EVALUATORS.find((item) => item.id === evaluatorId);
  if (evaluator === undefined) {
    return EMPTY_METRICS;
  }
  const ratedRows = rows.filter((row) => ratings.has(row.frameId));
  return metricsFor(ratedRows, ratings, evaluator, "all");
};
