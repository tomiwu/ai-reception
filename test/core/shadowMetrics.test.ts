import { describe, expect, it } from "vitest";
import type { HumanStoredLabel } from "../../src/core/labelMerge.ts";
import { buildShadowReport, overallAgreementRate } from "../../src/core/shadowMetrics.ts";
import type { ShadowRecordView } from "../../src/core/shadowRecord.ts";

const humanLabel = (
  persons: number,
  source: HumanStoredLabel["source"] = "human_explicit",
): HumanStoredLabel => ({
  frameId: "1000",
  zone: "guest",
  verdict: "wrong",
  persons,
  by: "owner",
  source,
  channel: "telegram",
  at: 2_000,
});

const record = (
  overrides: Partial<ShadowRecordView> & Pick<ShadowRecordView, "receptionState">,
): ShadowRecordView => ({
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
    expect(report.states.map((state) => state.state)).toEqual([
      "GUEST_WAITING",
      "EMPTY",
      "STAFF_ONLY",
      "SERVING",
    ]);
    expect(report.states[2]?.zones.guest).toBeUndefined();
    expect(report.states[3]?.zones.guest).toBeUndefined();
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

  it("uses a merged human label for GUEST_WAITING occupied recall", () => {
    const guest = (persons: number) => ({
      zone: "guest" as const,
      persons,
      confidence: 0.9,
      model: "llm",
      reused: false,
    });
    const local = (persons: number) => ({
      zone: "guest" as const,
      persons,
      confidence: 0.8,
      model: "local",
    });
    const records = [
      record({
        receptionState: "GUEST_WAITING",
        llm: [guest(1)],
        local: [local(1)],
        agree: { guest: true },
      }),
      record({
        frameId: "2000",
        at: 2_000,
        receptionState: "GUEST_WAITING",
        llm: [guest(1)],
        local: [local(0)],
        agree: { guest: false },
        human: [humanLabel(0)],
      }),
      record({
        frameId: "3000",
        at: 3_000,
        receptionState: "GUEST_WAITING",
        llm: [guest(0)],
        local: [local(1)],
        agree: { guest: false },
        human: [humanLabel(2, "human_implicit")],
      }),
    ];
    const report = buildShadowReport(records);
    const zone = report.states[0]?.zones.guest;
    // LLM reference: agree 1/3, tp 1, fn 1, fp 1.
    expect(zone?.count).toBe(3);
    expect(zone?.agreementRate).toBeCloseTo(1 / 3);
    expect(zone?.precision1Plus).toBeCloseTo(0.5);
    expect(zone?.recall1Plus).toBeCloseTo(0.5);
    expect(zone?.f11Plus).toBeCloseTo(0.5);
    expect(zone?.confusion.matrix["0"]?.["1"]).toBe(1);
    // Human truth: frame 2 is empty, frame 3 is occupied. Recall is 2/2.
    expect(report.guestWaitingOccupiedRecall).toBeCloseTo(1);
  });

  it("counts class 2+ in the confusion matrix", () => {
    const report = buildShadowReport([
      record({
        receptionState: "SERVING",
        llm: [
          { zone: "guest", persons: 2, confidence: 0.9, model: "llm", reused: false },
          { zone: "staff", persons: 1, confidence: 0.9, model: "llm", reused: false },
        ],
        local: [
          { zone: "guest", persons: 3, confidence: 0.8, model: "local" },
          { zone: "staff", persons: 0, confidence: 0.4, model: "local" },
        ],
        agree: { guest: true, staff: false },
      }),
    ]);
    const serving = report.states.find((state) => state.state === "SERVING");
    expect(serving?.zones.guest?.confusion.matrix["2+"]?.["2+"]).toBe(1);
    expect(serving?.zones.guest?.agreementRate).toBe(1);
    expect(serving?.zones.staff?.recall1Plus).toBe(0);
    expect(serving?.zones.staff?.confusion.matrix["1"]?.["0"]).toBe(1);
  });

  it("leaves a local-only frame out of the agreement rate", () => {
    const compared = record({ receptionState: "EMPTY", agree: { guest: true, staff: true } });
    const localOnly = record({
      frameId: "2000",
      at: 2_000,
      receptionState: "GUEST_WAITING",
      llm: [],
      agree: { guest: false },
      chosen: "local",
    });
    expect(overallAgreementRate([compared, localOnly])).toBe(1);
  });

  it("leaves a frame with no local labels out of the agreement rate", () => {
    const row = record({ receptionState: "EMPTY", agree: { guest: false } });
    const { local, ...withoutLocal } = row;
    expect(local).toBeDefined();
    expect(overallAgreementRate([withoutLocal])).toBe(0);
  });
});
