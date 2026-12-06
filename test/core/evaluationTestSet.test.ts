import { describe, expect, it } from "vitest";
import type { EvaluationRating } from "../../src/core/evaluationRating.ts";
import { buildEvaluationTestSet } from "../../src/core/evaluationTestSet.ts";
import { humanTruthFromTelegram } from "../../src/core/evaluationView.ts";

const rating = (frameId: string): EvaluationRating => ({
  frameId,
  at: Number(frameId),
  truth: { waitingGuest: true, staffPresent: false },
  evaluators: {},
  channel: "telegram",
  by: "operator",
  source: "human_explicit",
});

describe("buildEvaluationTestSet", () => {
  it("includes every human-rated frame id", () => {
    const ratings = new Map<string, EvaluationRating>([
      ["100", rating("100")],
      ["200", { ...rating("200"), channel: "bar_app" }],
      ["300", rating("300")],
    ]);

    const testSet = buildEvaluationTestSet(ratings);

    expect([...testSet.frameIds].sort()).toEqual(["100", "200", "300"]);
    expect(testSet.rows).toHaveLength(3);
    expect(testSet.rows[0]?.truth.waitingGuest).toBe(true);
  });

  it("includes Telegram false alarm and I am coming ratings", () => {
    const coming = humanTruthFromTelegram("coming", 1);
    const falseAlarm = humanTruthFromTelegram("false_alert", 0);
    const ratings = new Map<string, EvaluationRating>([
      ["1", { ...rating("1"), truth: coming, channel: "telegram" }],
      ["2", { ...rating("2"), truth: falseAlarm, channel: "telegram" }],
    ]);

    const testSet = buildEvaluationTestSet(ratings);

    expect(testSet.rows.map((row) => row.frameId).sort()).toEqual(["1", "2"]);
    expect(testSet.rows.find((row) => row.frameId === "1")?.truth).toEqual({
      waitingGuest: true,
      staffPresent: false,
    });
    expect(testSet.rows.find((row) => row.frameId === "2")?.truth).toEqual({
      waitingGuest: false,
      staffPresent: false,
    });
  });

  it("is empty when there are no ratings", () => {
    const testSet = buildEvaluationTestSet(new Map());

    expect(testSet.frameIds).toEqual([]);
    expect(testSet.rows).toEqual([]);
  });
});
