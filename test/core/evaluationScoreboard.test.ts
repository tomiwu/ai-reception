import { describe, expect, it } from "vitest";
import type { EvaluationRating } from "../../src/core/evaluationRating.ts";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import {
  buildEvaluationScoreboard,
  type EvaluationScoreboard,
  filterRatedRowsInWindow,
  scoreboardMetricsForEvaluator,
} from "../../src/core/evaluationScoreboard.ts";
import type { EvaluationTruth } from "../../src/core/evaluationRating.ts";

const DAY_MS = 86_400_000;
const NOW = 10 * DAY_MS;

const record = (
  at: number,
  guestYes: boolean,
  staffYes: boolean,
  overrides: Partial<EvaluationRecord> = {},
): EvaluationRecord => ({
  frameId: String(at),
  at,
  trigger: "alert_candidate",
  liveEvaluator: "flash_lite",
  yolox: {
    status: "ok",
    latencyMs: 10,
    costUsdEstimate: 0,
    modelId: "yolox-s",
    guestCount: guestYes ? 1 : 0,
    staffCount: staffYes ? 1 : 0,
    alertCandidate: guestYes && !staffYes,
  },
  flashLite: {
    status: "ok",
    latencyMs: 20,
    costUsdEstimate: 0.0001,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "pv1",
    zones: [
      { zone: "guest", persons: guestYes ? 1 : 0, confidence: 0.9 },
      { zone: "staff", persons: staffYes ? 1 : 0, confidence: 0.9 },
    ],
  },
  decision1: {
    status: "ok",
    latencyMs: 30,
    costUsdEstimate: 0.0002,
    modelId: "d1",
    questionListVersionId: "qv1",
    answers: [
      { questionId: "waiting_guest", noul: guestYes ? 0.9 : 0.1, confidence: 0.9 },
      { questionId: "staff_present", noul: staffYes ? 0.9 : 0.1, confidence: 0.9 },
    ],
  },
  ...overrides,
});

const rating = (frameId: string, truth: EvaluationTruth): EvaluationRating => ({
  frameId,
  at: Number(frameId) + 1,
  truth,
  evaluators: {},
  channel: "dashboard",
  by: "lan",
  source: "human_explicit",
});

describe("evaluationScoreboard", () => {
  const rows = [
    // Correct: guest waiting, no staff.
    record(NOW - 1_000, true, false, {
      flashLite: {
        status: "ok",
        latencyMs: 100,
        costUsdEstimate: 0.001,
        modelId: "gemini-3.5-flash-lite",
        promptVersionId: "pv1",
        zones: [
          { zone: "guest", persons: 1, confidence: 0.9 },
          { zone: "staff", persons: 0, confidence: 0.9 },
        ],
      },
    }),
    // Missed waiting guest: truth says guest, flash-lite says no.
    record(NOW - 2_000, false, false),
    // False alert: truth says no guest, flash-lite says guest and no staff.
    record(NOW - 3_000, true, false),
    // Correct inside last 7 days but outside last day.
    record(NOW - 2 * DAY_MS, true, false),
    // Unrated row: must not affect accuracy.
    record(NOW - 4_000, false, true),
  ];

  const ratings = new Map<string, EvaluationRating>([
    [String(NOW - 1_000), rating(String(NOW - 1_000), { waitingGuest: true, staffPresent: false })],
    [String(NOW - 2_000), rating(String(NOW - 2_000), { waitingGuest: true, staffPresent: false })],
    [
      String(NOW - 3_000),
      rating(String(NOW - 3_000), { waitingGuest: false, staffPresent: false }),
    ],
    [
      String(NOW - 2 * DAY_MS),
      rating(String(NOW - 2 * DAY_MS), { waitingGuest: true, staffPresent: false }),
    ],
  ]);

  it("filters windows by rated rows with human truth", () => {
    const dayRows = filterRatedRowsInWindow(rows, ratings, "day", NOW);
    expect(dayRows.map((row) => row.frameId)).toEqual([
      String(NOW - 1_000),
      String(NOW - 2_000),
      String(NOW - 3_000),
    ]);
    const weekRows = filterRatedRowsInWindow(rows, ratings, "week", NOW);
    expect(weekRows).toHaveLength(4);
    const allRows = filterRatedRowsInWindow(rows, ratings, "all", NOW);
    expect(allRows).toHaveLength(4);
  });

  it("computes flash-lite metrics for the day window", () => {
    const dayRows = filterRatedRowsInWindow(rows, ratings, "day", NOW);
    const metrics = scoreboardMetricsForEvaluator(dayRows, ratings, "flash_lite", NOW, "day");
    // One missed waiting guest (row 2), one false alert (row 3), one correct triplet match (row 1).
    expect(metrics.empty).toBe(false);
    expect(metrics.ratedRows).toBe(3);
    expect(metrics.missedWaitingGuests).toBe(1);
    expect(metrics.falseAlerts).toBe(1);
    expect(metrics.accuracy).toBeCloseTo(1 / 3);
    expect(metrics.latencyP50Ms).toBe(20);
    expect(metrics.latencyP95Ms).toBe(100);
    expect(metrics.callsPerDay).toBe(3);
    expect(metrics.costPerDayUsd).toBeCloseTo(0.0012);
  });

  it("shows an empty window without a fake perfect score", () => {
    const oldOnly = rows.filter((row) => row.at < NOW - 8 * DAY_MS);
    const metrics = scoreboardMetricsForEvaluator(oldOnly, ratings, "flash_lite", NOW, "day");
    expect(metrics.empty).toBe(true);
    expect(metrics.accuracy).toBeNull();
    expect(metrics.ratedRows).toBe(0);
  });

  it("builds grouped scoreboards for each window", () => {
    const board: EvaluationScoreboard = buildEvaluationScoreboard(rows, ratings, NOW);
    expect(board.windows.map((window) => window.window)).toEqual(["day", "week", "all"]);
    const day = board.windows[0];
    expect(day?.empty).toBe(false);
    const flash = day?.byEvaluator.find((group) => group.id === "flash_lite");
    expect(flash?.metrics.accuracy).toBeCloseTo(1 / 3);
    const prompt = day?.byVersion.find((group) => group.id === "prompt:pv1");
    expect(prompt?.metrics.ratedRows).toBe(3);
    const week = board.windows[1];
    expect(week?.byEvaluator.find((group) => group.id === "flash_lite")?.metrics.ratedRows).toBe(4);
    const emptyDay = buildEvaluationScoreboard([], ratings, NOW);
    expect(emptyDay.windows[0]?.empty).toBe(true);
  });
});
