import { describe, expect, it } from "vitest";
import type { EvaluationRating, EvaluationTruth } from "../../src/core/evaluationRating.ts";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import type { ReplayFrameOutcome } from "../../src/core/evaluationReplay.ts";
import { buildReplayComparison } from "../../src/core/evaluationReplayCompare.ts";

const truth = (waitingGuest: boolean, staffPresent: boolean): EvaluationTruth => ({
  waitingGuest,
  staffPresent,
});

const record = (frameId: string, guestYes: boolean, staffYes: boolean): EvaluationRecord => ({
  frameId,
  at: Number(frameId),
  trigger: "alert_candidate",
  liveEvaluator: "flash_lite",
  yolox: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "yolox-s",
    guestCount: guestYes ? 1 : 0,
    staffCount: staffYes ? 1 : 0,
    alertCandidate: guestYes && !staffYes,
  },
  flashLite: {
    status: "ok",
    latencyMs: 10,
    costUsdEstimate: 0.0001,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "live-prompt",
    zones: [
      { zone: "guest", persons: guestYes ? 1 : 0, confidence: 0.9 },
      { zone: "staff", persons: staffYes ? 1 : 0, confidence: 0.9 },
    ],
  },
  decision1: {
    status: "ok",
    latencyMs: 20,
    costUsdEstimate: 0.0002,
    modelId: "decision-1",
    questionListVersionId: "live-q",
    answers: [
      { questionId: "waiting_guest", noul: guestYes ? 0.9 : 0.1, confidence: 0.9 },
      { questionId: "staff_present", noul: staffYes ? 0.9 : 0.1, confidence: 0.9 },
    ],
  },
});

const rating = (frameId: string, t: EvaluationTruth): EvaluationRating => ({
  frameId,
  at: Number(frameId) + 1,
  truth: t,
  evaluators: {},
  channel: "dashboard",
  by: "lan",
  source: "human_explicit",
});

const flashReplay = (
  frameId: string,
  guestYes: boolean,
  staffYes: boolean,
): ReplayFrameOutcome => ({
  frameId,
  status: "ok",
  evaluator: "flash_lite",
  result: {
    status: "ok",
    latencyMs: 5,
    costUsdEstimate: 0.00005,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "draft-prompt",
    zones: [
      { zone: "guest", persons: guestYes ? 1 : 0, confidence: 0.8 },
      { zone: "staff", persons: staffYes ? 1 : 0, confidence: 0.8 },
    ],
  },
});

describe("buildReplayComparison", () => {
  it("compares live and replay metrics and lists disagreements", () => {
    const ratings = new Map<string, EvaluationRating>([
      ["1", rating("1", truth(true, false))],
      ["2", rating("2", truth(false, false))],
      ["3", rating("3", truth(true, false))],
    ]);
    const records = new Map([
      ["1", record("1", true, false)],
      ["2", record("2", false, false)],
      ["3", record("3", true, false)],
    ]);
    const replayOutcomes: ReadonlyArray<ReplayFrameOutcome> = [
      flashReplay("1", true, false),
      flashReplay("2", true, false),
      flashReplay("3", false, false),
    ];

    const comparison = buildReplayComparison({
      evaluator: "flash_lite",
      records,
      ratings,
      replayOutcomes,
    });

    expect(comparison.live.metrics.accuracy).toBeCloseTo(1);
    expect(comparison.replay.metrics.accuracy).toBeCloseTo(1 / 3);
    expect(comparison.live.metrics.missedWaitingGuests).toBe(0);
    expect(comparison.replay.metrics.falseAlerts).toBe(1);
    expect(comparison.replay.metrics.missedWaitingGuests).toBe(1);
    expect(comparison.disagreements.map((row) => row.frameId).sort()).toEqual(["2", "3"]);
    expect(comparison.disagreements.some((row) => row.replayDiffersFromLive)).toBe(true);
  });

  it("scores live and replay on the same completed frames", () => {
    const ratings = new Map<string, EvaluationRating>([
      ["1", rating("1", truth(true, false))],
      ["2", rating("2", truth(false, false))],
    ]);
    const records = new Map([
      ["1", record("1", true, false)],
      ["2", record("2", true, false)],
    ]);
    const replayOutcomes: ReadonlyArray<ReplayFrameOutcome> = [
      flashReplay("1", true, false),
      { frameId: "2", status: "error", evaluator: "flash_lite", reason: "timeout" },
    ];

    const comparison = buildReplayComparison({
      evaluator: "flash_lite",
      records,
      ratings,
      replayOutcomes,
    });

    expect(comparison.live.metrics.accuracy).toBe(1);
    expect(comparison.replay.metrics.accuracy).toBe(1);
    expect(comparison.live.metrics.ratedRows).toBe(1);
    expect(comparison.disagreements).toHaveLength(0);
  });
});
