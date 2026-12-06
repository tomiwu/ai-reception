import type { EvaluationRating } from "./evaluationRating.ts";
import type { EvaluationRecord } from "./evaluationRecord.ts";
import type { ReplayEvaluator, ReplayFrameOutcome } from "./evaluationReplay.ts";
import { evaluationMetricsForEvaluator, type ScoreboardMetrics } from "./evaluationScoreboard.ts";
import {
  decision1Triplet,
  flashLiteTriplet,
  tripletMatchesTruth,
  type EvaluatorTriplet,
} from "./evaluationView.ts";

export type ReplayDisagreementRow = {
  readonly frameId: string;
  readonly truth: EvaluationRating["truth"];
  readonly live: EvaluatorTriplet;
  readonly replay: EvaluatorTriplet;
  readonly replayMatchesTruth: boolean | undefined;
  readonly liveMatchesTruth: boolean | undefined;
  readonly replayDiffersFromLive: boolean;
};

export type ReplayComparison = {
  readonly evaluator: ReplayEvaluator;
  readonly live: {
    readonly label: string;
    readonly metrics: ScoreboardMetrics;
  };
  readonly replay: {
    readonly label: string;
    readonly metrics: ScoreboardMetrics;
  };
  readonly disagreements: ReadonlyArray<ReplayDisagreementRow>;
};

const tripletFor = (evaluator: ReplayEvaluator, record: EvaluationRecord): EvaluatorTriplet =>
  evaluator === "flash_lite"
    ? flashLiteTriplet(record.flashLite)
    : decision1Triplet(record.decision1);

const mergeReplay = (
  record: EvaluationRecord,
  outcome: ReplayFrameOutcome,
): EvaluationRecord | undefined => {
  if (outcome.status !== "ok") {
    return undefined;
  }
  if (outcome.evaluator === "flash_lite") {
    return { ...record, flashLite: outcome.result as EvaluationRecord["flashLite"] };
  }
  return { ...record, decision1: outcome.result as EvaluationRecord["decision1"] };
};

const tripletDiffers = (left: EvaluatorTriplet, right: EvaluatorTriplet): boolean =>
  (left.waitingGuest !== undefined &&
    right.waitingGuest !== undefined &&
    left.waitingGuest !== right.waitingGuest) ||
  (left.staffPresent !== undefined &&
    right.staffPresent !== undefined &&
    left.staffPresent !== right.staffPresent);

export const buildReplayComparison = (input: {
  readonly evaluator: ReplayEvaluator;
  readonly records: ReadonlyMap<string, EvaluationRecord>;
  readonly ratings: ReadonlyMap<string, EvaluationRating>;
  readonly replayOutcomes: ReadonlyArray<ReplayFrameOutcome>;
  readonly replayLabel?: string;
  readonly liveLabel?: string;
}): ReplayComparison => {
  const liveRows = [...input.ratings.keys()]
    .map((frameId) => input.records.get(frameId))
    .filter((row): row is EvaluationRecord => row !== undefined);

  const replayByFrame = new Map(
    input.replayOutcomes.map((outcome) => [outcome.frameId, outcome] as const),
  );

  const replayRows = liveRows.flatMap((record) => {
    const outcome = replayByFrame.get(record.frameId);
    if (outcome === undefined) {
      return [];
    }
    const merged = mergeReplay(record, outcome);
    return merged === undefined ? [] : [merged];
  });

  const disagreements: Array<ReplayDisagreementRow> = [];
  for (const record of liveRows) {
    const truth = input.ratings.get(record.frameId)?.truth;
    const outcome = replayByFrame.get(record.frameId);
    if (truth === undefined || outcome === undefined || outcome.status !== "ok") {
      continue;
    }
    const liveTriplet = tripletFor(input.evaluator, record);
    const merged = mergeReplay(record, outcome);
    if (merged === undefined) {
      continue;
    }
    const replayTriplet = tripletFor(input.evaluator, merged);
    const liveMatches = tripletMatchesTruth(liveTriplet, truth);
    const replayMatches = tripletMatchesTruth(replayTriplet, truth);
    if (
      replayMatches === false ||
      liveMatches === false ||
      tripletDiffers(liveTriplet, replayTriplet)
    ) {
      disagreements.push({
        frameId: record.frameId,
        truth,
        live: liveTriplet,
        replay: replayTriplet,
        liveMatchesTruth: liveMatches,
        replayMatchesTruth: replayMatches,
        replayDiffersFromLive: tripletDiffers(liveTriplet, replayTriplet),
      });
    }
  }

  return {
    evaluator: input.evaluator,
    live: {
      label: input.liveLabel ?? "Live",
      metrics: evaluationMetricsForEvaluator(input.evaluator, liveRows, input.ratings),
    },
    replay: {
      label: input.replayLabel ?? "Replay",
      metrics: evaluationMetricsForEvaluator(input.evaluator, replayRows, input.ratings),
    },
    disagreements,
  };
};
