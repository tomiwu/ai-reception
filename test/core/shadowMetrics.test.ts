import { describe, expect, it } from "vitest";
import { buildShadowReport, overallAgreementRate } from "../../src/core/shadowMetrics.ts";
import type { ShadowRecord } from "../../src/core/shadowRecord.ts";

const record = (
  overrides: Partial<ShadowRecord> & Pick<ShadowRecord, "receptionState">,
): ShadowRecord => ({
  frameId: "1000",
  at: 1_000,
  llm: overrides.llm ?? [
    { zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false },
    { zone: "staff", persons: 0, confidence: 0.9, model: "llm", reused: false },
  ],
  local: overrides.local ?? [
    { zone: "guest", persons: 1, confidence: 0.8, model: "local" },
    { zone: "staff", persons: 0, confidence: 0.7, model: "local" },
  ],
  agree: overrides.agree ?? { guest: true, staff: true },
  periodicSample: overrides.periodicSample ?? false,
  personFilterSkip: overrides.personFilterSkip ?? false,
  ...overrides,
  receptionState: overrides.receptionState,
});

describe("shadowMetrics", () => {
  it("lists GUEST_WAITING first and matches hand-computed guest zone 1+ metrics", () => {
    const records = [
      record({
        receptionState: "GUEST_WAITING",
        llm: [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false }],
        local: [{ zone: "guest", persons: 1, confidence: 0.8, model: "local" }],
        agree: { guest: true },
      }),
      record({
        frameId: "2000",
        at: 2_000,
        receptionState: "GUEST_WAITING",
        llm: [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false }],
        local: [{ zone: "guest", persons: 0, confidence: 0.6, model: "local" }],
        agree: { guest: false },
      }),
      record({
        frameId: "3000",
        at: 3_000,
        receptionState: "EMPTY",
        llm: [{ zone: "guest", persons: 0, confidence: 0.9, model: "llm", reused: false }],
        local: [{ zone: "guest", persons: 0, confidence: 0.8, model: "local" }],
        agree: { guest: true },
      }),
    ];
    const report = buildShadowReport(records);
    expect(report.states[0]?.state).toBe("GUEST_WAITING");
    const guest = report.states[0]?.zones.guest;
    expect(guest?.count).toBe(2);
    expect(guest?.agreementRate).toBeCloseTo(0.5);
    // tp 1, fn 1, precision 1, recall 0.5, f1 2/3.
    expect(guest?.precision1Plus).toBeCloseTo(1);
    expect(guest?.recall1Plus).toBeCloseTo(0.5);
    expect(guest?.f11Plus).toBeCloseTo(2 / 3);
    expect(guest?.confusion.matrix["1"]?.["1"]).toBe(1);
    expect(guest?.confusion.matrix["1"]?.["0"]).toBe(1);
    expect(report.guestWaitingOccupiedRecall).toBeCloseTo(0.5);
    expect(overallAgreementRate(records)).toBeCloseTo(2 / 3);
  });
});
