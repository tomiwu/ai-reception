import { describe, expect, it } from "vitest";
import type { EvaluationRating, EvaluationTruth } from "../../src/core/evaluationRating.ts";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import {
  buildEvaluationScoreboard,
  type ScoreboardWindowId,
} from "../../src/core/evaluationScoreboard.ts";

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

const ratingsOf = (
  entries: ReadonlyArray<readonly [number, EvaluationTruth]>,
): Map<string, EvaluationRating> =>
  new Map(entries.map(([at, truth]) => [String(at), rating(String(at), truth)]));

const GUEST_ONLY: EvaluationTruth = { waitingGuest: true, staffPresent: false };
const NOBODY: EvaluationTruth = { waitingGuest: false, staffPresent: false };

describe("buildEvaluationScoreboard", () => {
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
    // Missed waiting guest: truth says guest, the evaluators say no.
    record(NOW - 2_000, false, false),
    // False alert: truth says no guest, the evaluators say guest and no staff.
    record(NOW - 3_000, true, false),
    // Correct. Inside the last 7 days, but not inside the last day.
    record(NOW - 2 * DAY_MS, true, false),
    // Unrated row: it must not change the scores.
    record(NOW - 4_000, false, true),
    // Correct rated row older than 7 days: only in the "all" window.
    record(NOW - 9 * DAY_MS, false, false),
  ];

  const ratings = ratingsOf([
    [NOW - 1_000, GUEST_ONLY],
    [NOW - 2_000, GUEST_ONLY],
    [NOW - 3_000, NOBODY],
    [NOW - 2 * DAY_MS, GUEST_ONLY],
    [NOW - 9 * DAY_MS, NOBODY],
  ]);

  const board = buildEvaluationScoreboard(rows, ratings, NOW);
  const windowOf = (id: ScoreboardWindowId) => board.windows.find((item) => item.window === id);
  const flashLite = (id: ScoreboardWindowId) =>
    windowOf(id)?.byEvaluator.find((group) => group.id === "flash_lite")?.metrics;

  it("gives the day, week and all windows in this order", () => {
    expect(board.windows.map((window) => window.window)).toEqual(["day", "week", "all"]);
  });

  it("counts one missed waiting guest, one false alert and two correct rows in the week", () => {
    const metrics = flashLite("week");
    expect(metrics?.empty).toBe(false);
    expect(metrics?.ratedRows).toBe(4);
    expect(metrics?.missedWaitingGuests).toBe(1);
    expect(metrics?.falseAlerts).toBe(1);
    expect(metrics?.accuracy).toBeCloseTo(2 / 4);
    expect(metrics?.latencyP50Ms).toBe(20);
    expect(metrics?.latencyP95Ms).toBe(100);
    expect(metrics?.callsPerDay).toBeCloseTo(4 / 7);
    expect(metrics?.costPerDayUsd).toBeCloseTo(0.0013 / 7);
  });

  it("uses only the rated rows of each window", () => {
    expect(flashLite("day")?.ratedRows).toBe(3);
    expect(flashLite("day")?.accuracy).toBeCloseTo(1 / 3);
    expect(flashLite("day")?.callsPerDay).toBe(3);
    expect(flashLite("day")?.costPerDayUsd).toBeCloseTo(0.0012);
    expect(flashLite("all")?.ratedRows).toBe(5);
    expect(flashLite("all")?.accuracy).toBeCloseTo(3 / 5);
    // The rows of the all window cover 9 days. The divisor is 9 + 1 days.
    expect(flashLite("all")?.callsPerDay).toBeCloseTo(5 / 10);
  });

  it("counts a false alert when the evaluator alerts and staff is present", () => {
    const at = NOW - 5_000;
    const day = buildEvaluationScoreboard(
      [record(at, true, false)],
      ratingsOf([[at, { waitingGuest: true, staffPresent: true }]]),
      NOW,
    ).windows[0];
    const metrics = day?.byEvaluator.find((group) => group.id === "yolox")?.metrics;
    expect(metrics?.falseAlerts).toBe(1);
    expect(metrics?.missedWaitingGuests).toBe(0);
    expect(metrics?.accuracy).toBe(0);
  });

  it("groups by model, prompt and question version", () => {
    const day = windowOf("day");
    expect(day?.byVersion.map((group) => [group.id, group.label])).toEqual([
      ["model:yolox-s", "Model yolox-s"],
      ["prompt:pv1", "Prompt pv1"],
      ["questions:qv1", "Questions qv1"],
    ]);
    expect(day?.byVersion.find((group) => group.id === "prompt:pv1")?.metrics.ratedRows).toBe(3);
  });

  it("keeps the full version id when it contains a colon", () => {
    const at = NOW - 6_000;
    const base = record(at, true, false);
    const flashLiteEntry: EvaluationRecord["flashLite"] = {
      status: "ok",
      latencyMs: 20,
      costUsdEstimate: 0,
      modelId: "gemini-3.5-flash-lite",
      promptVersionId: "pv:2026-12:a",
      zones: [],
    };
    const day = buildEvaluationScoreboard(
      [{ ...base, flashLite: flashLiteEntry }],
      ratingsOf([[at, GUEST_ONLY]]),
      NOW,
    ).windows[0];
    const prompt = day?.byVersion.find((group) => group.id === "prompt:pv:2026-12:a");
    expect(prompt?.label).toBe("Prompt pv:2026-12:a");
  });

  it("shows an empty state, not a perfect score, when a window has no rated rows", () => {
    for (const window of buildEvaluationScoreboard(rows, new Map(), NOW).windows) {
      expect(window.empty).toBe(true);
      expect(window.byVersion).toEqual([]);
      for (const group of window.byEvaluator) {
        expect(group.metrics.empty).toBe(true);
        expect(group.metrics.accuracy).toBeNull();
        expect(group.metrics.ratedRows).toBe(0);
      }
    }
  });

  it("shows an empty group when the evaluator has an error on all rated rows", () => {
    const at = NOW - 7_000;
    const day = buildEvaluationScoreboard(
      [
        record(at, true, false, {
          decision1: { status: "error", costUsdEstimate: 0, reason: "timeout" },
        }),
      ],
      ratingsOf([[at, GUEST_ONLY]]),
      NOW,
    ).windows[0];
    expect(day?.empty).toBe(false);
    const decision1 = day?.byEvaluator.find((group) => group.id === "decision1")?.metrics;
    expect(decision1?.empty).toBe(true);
    expect(decision1?.accuracy).toBeNull();
    expect(day?.byEvaluator.find((group) => group.id === "yolox")?.metrics.accuracy).toBe(1);
  });
});
