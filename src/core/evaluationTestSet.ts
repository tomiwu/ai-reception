import type { EvaluationRating } from "./evaluationRating.ts";

export type EvaluationTestSetRow = {
  readonly frameId: string;
  readonly truth: EvaluationRating["truth"];
  readonly ratedAt: number;
  readonly channel: EvaluationRating["channel"];
};

export type EvaluationTestSet = {
  readonly frameIds: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<EvaluationTestSetRow>;
};

// Every human-rated frame is in the test set. Ratings come from the dashboard and from Telegram feedback.
export const buildEvaluationTestSet = (
  ratings: ReadonlyMap<string, EvaluationRating>,
): EvaluationTestSet => {
  const rows = [...ratings.values()].map((rating) => ({
    frameId: rating.frameId,
    truth: rating.truth,
    ratedAt: rating.at,
    channel: rating.channel,
  }));
  rows.sort((left, right) => right.ratedAt - left.ratedAt);
  return { frameIds: rows.map((row) => row.frameId), rows };
};
