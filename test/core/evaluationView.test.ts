import { describe, expect, it } from "vitest";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import {
  applyEvaluationFilters,
  buildEvaluatorMarks,
  evaluatorMarksForSave,
  compareEvaluationRows,
  flashLiteTriplet,
  hasDisagreement,
  humanTruthFromTelegram,
  sortEvaluationRows,
  yoloxTriplet,
} from "../../src/core/evaluationView.ts";
import type { EvaluationRating } from "../../src/core/evaluationRating.ts";

const okRecord = (overrides: Partial<EvaluationRecord> = {}): EvaluationRecord => ({
  frameId: "1000",
  at: 1000,
  trigger: "alert_candidate",
  liveEvaluator: "flash_lite",
  yolox: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "yolox-s-onnx",
    guestCount: 1,
    staffCount: 0,
    alertCandidate: true,
  },
  flashLite: {
    status: "ok",
    latencyMs: 2,
    costUsdEstimate: 0,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "p1",
    zones: [
      { zone: "guest", persons: 1, confidence: 0.9 },
      { zone: "staff", persons: 0, confidence: 0.9 },
    ],
  },
  decision1: {
    status: "ok",
    latencyMs: 3,
    costUsdEstimate: 0,
    modelId: "gemini-decision-1",
    questionListVersionId: "q1",
    answers: [
      { questionId: "waiting_guest", noul: 0.9, confidence: 0.9 },
      { questionId: "staff_present", noul: 0.1, confidence: 0.9 },
    ],
  },
  ...overrides,
});

const rating = (truth: EvaluationRating["truth"]): EvaluationRating => ({
  frameId: "1000",
  at: 2000,
  truth,
  evaluators: {
    yolox: { correct: true },
    flash_lite: { correct: true },
    decision1: { correct: true },
  },
  channel: "dashboard",
  by: "rater",
  source: "human_explicit",
});

describe("evaluation view", () => {
  it("detects disagreement between evaluators on waiting guest", () => {
    const row = okRecord({
      flashLite: {
        status: "ok",
        latencyMs: 1,
        costUsdEstimate: 0,
        modelId: "m",
        promptVersionId: "p",
        zones: [
          { zone: "guest", persons: 0, confidence: 0.9 },
          { zone: "staff", persons: 0, confidence: 0.9 },
        ],
      },
    });
    expect(hasDisagreement(row)).toBe(true);
    expect(yoloxTriplet(row.yolox).waitingGuest).toBe(true);
    expect(flashLiteTriplet(row.flashLite).waitingGuest).toBe(false);
  });

  it("lists disagreements first, then by time descending", () => {
    const agree = okRecord({ frameId: "3000", at: 3000 });
    const disagree = okRecord({
      frameId: "2000",
      at: 2000,
      decision1: {
        status: "ok",
        latencyMs: 1,
        costUsdEstimate: 0,
        modelId: "m",
        questionListVersionId: "q",
        answers: [{ questionId: "waiting_guest", noul: 0.1, confidence: 0.9 }],
      },
    });
    const sorted = sortEvaluationRows([agree, disagree], new Map());
    expect(sorted.map((row) => row.frameId)).toEqual(["2000", "3000"]);
    expect(compareEvaluationRows(disagree, agree, undefined, undefined)).toBeLessThan(0);
  });

  it("filters by date, disagreement, rated and unrated", () => {
    const rows = [
      okRecord({ frameId: "1000", at: 1000 }),
      okRecord({
        frameId: "2000",
        at: 2000,
        flashLite: {
          status: "ok",
          latencyMs: 1,
          costUsdEstimate: 0,
          modelId: "m",
          promptVersionId: "p",
          zones: [{ zone: "guest", persons: 0, confidence: 0.5 }],
        },
      }),
    ];
    const ratings = new Map<string, EvaluationRating>([
      ["1000", rating({ waitingGuest: true, staffPresent: false })],
    ]);
    const byDate = applyEvaluationFilters(rows, ratings, { fromAt: 1500, toAt: 2500 });
    expect(byDate.map((row) => row.frameId)).toEqual(["2000"]);
    const disagreeOnly = applyEvaluationFilters(rows, ratings, { disagreementOnly: true });
    expect(disagreeOnly.map((row) => row.frameId)).toEqual(["2000"]);
    const rated = applyEvaluationFilters(rows, ratings, { rated: true });
    expect(rated.map((row) => row.frameId)).toEqual(["1000"]);
    const unrated = applyEvaluationFilters(rows, ratings, { unrated: true });
    expect(unrated.map((row) => row.frameId)).toEqual(["2000"]);
  });

  it("maps Telegram feedback to human truth", () => {
    expect(humanTruthFromTelegram("coming", 1)).toEqual({
      waitingGuest: true,
      staffPresent: false,
    });
    expect(humanTruthFromTelegram("false_alert", 1)).toEqual({
      waitingGuest: true,
      staffPresent: true,
    });
    expect(humanTruthFromTelegram("false_alert", 0)).toEqual({
      waitingGuest: false,
      staffPresent: false,
    });
  });

  it("builds per-evaluator marks from human truth", () => {
    const row = okRecord();
    const marks = buildEvaluatorMarks(row, { waitingGuest: true, staffPresent: false });
    expect(marks.yolox?.correct).toBe(true);
    expect(marks.flash_lite?.correct).toBe(true);
    expect(marks.decision1?.correct).toBe(true);
    const bad = buildEvaluatorMarks(row, { waitingGuest: false, staffPresent: false });
    expect(bad.yolox?.correct).toBe(false);
  });

  it("lets manual marks override auto marks for one evaluator", () => {
    const row = okRecord();
    const truth = { waitingGuest: true, staffPresent: false };
    const marks = evaluatorMarksForSave(row, truth, { yolox: { correct: false } });
    expect(marks.yolox?.correct).toBe(false);
    expect(marks.flash_lite?.correct).toBe(true);
  });

  it("counts a ✗ mark from the rater as a disagreement", () => {
    const row = okRecord();
    const truth = { waitingGuest: true, staffPresent: false };
    expect(hasDisagreement(row, rating(truth))).toBe(false);
    const marked: EvaluationRating = {
      ...rating(truth),
      evaluators: { yolox: { correct: false } },
    };
    expect(hasDisagreement(row, marked)).toBe(true);
  });
});
