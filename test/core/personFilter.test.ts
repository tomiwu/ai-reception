import { describe, expect, it } from "vitest";
import {
  cropBoxesToFrame,
  decidePersonFilter,
  isAlertCandidate,
  type PersonFilterInput,
  personsInZone,
  staffPersonsInZone,
} from "../../src/core/personFilter.ts";
import type { NamedZoneShape } from "../../src/core/zones.ts";

const guestRect: NamedZoneShape = {
  zone: "guest",
  shape: { _tag: "Rect", x: 0.3, y: 0.3, w: 0.4, h: 0.4 },
};
const staffRect: NamedZoneShape = {
  zone: "staff",
  shape: { _tag: "Rect", x: 0, y: 0, w: 0.25, h: 0.25 },
};

const base = (overrides: Partial<PersonFilterInput> = {}): PersonFilterInput => ({
  motionReason: "changed",
  motionGateEnabled: true,
  boxes: [],
  zones: [guestRect],
  minConfidence: 0.5,
  staffMinConfidence: 0.2,
  lastRealLlmAt: 0,
  llmCallTimes: [],
  now: 1_000_000,
  sampleIntervalMs: 900_000,
  maxCallsPerDay: 500,
  ...overrides,
});

const box = (x: number, y: number, confidence: number, w = 0.1, h = 0.2) => ({
  x,
  y,
  w,
  h,
  confidence,
});

describe("isAlertCandidate", () => {
  it("is true when a guest is present and the staff zone is empty", () => {
    expect(isAlertCandidate([guestRect, staffRect], [box(0.35, 0.35, 0.8)], 0.5, 0.2)).toBe(true);
  });

  it("is false when the staff zone has a person", () => {
    expect(
      isAlertCandidate(
        [guestRect, staffRect],
        [box(0.35, 0.35, 0.8), box(0.05, 0.05, 0.8)],
        0.5,
        0.2,
      ),
    ).toBe(false);
  });

  it("is true without a staff zone and false without a guest", () => {
    expect(isAlertCandidate([guestRect], [box(0.35, 0.35, 0.8)], 0.5, 0.2)).toBe(true);
    expect(isAlertCandidate([guestRect, staffRect], [], 0.5, 0.2)).toBe(false);
  });

  it("is false when the staff-zone crop pass finds a low-score staff box", () => {
    const guest = box(0.35, 0.35, 0.8);
    // The crop is the staff zone plus a margin: 0-30% of a 1000 x 500 frame.
    const crop = { left: 0, top: 0, width: 300, height: 150 };
    const fromCrop = cropBoxesToFrame([box(0.1, 0.1, 0.3, 0.3, 0.5)], crop, 1000, 500);
    const zones = [guestRect, staffRect];
    expect(isAlertCandidate(zones, [guest], 0.5, 0.2)).toBe(true);
    expect(isAlertCandidate(zones, [guest, ...fromCrop], 0.5, 0.2)).toBe(false);
  });
});

describe("cropBoxesToFrame", () => {
  it("maps a crop box back to frame coordinates", () => {
    const mapped = cropBoxesToFrame(
      [box(0.5, 0.5, 0.9, 0.2, 0.2)],
      { left: 100, top: 50, width: 200, height: 100 },
      1000,
      500,
    );
    expect(mapped[0]?.x).toBeCloseTo(0.2);
    expect(mapped[0]?.y).toBeCloseTo(0.2);
  });
});

describe("decidePersonFilter", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly input: PersonFilterInput;
    readonly decision: "call_llm" | "reuse" | "skip_empty";
    readonly periodicSample: boolean;
  }> = [
    {
      name: "motion unchanged without a guest when the motion gate is on",
      input: base({
        motionReason: "unchanged",
        boxes: [],
        lastRealLlmAt: 500_000,
        now: 600_000,
      }),
      decision: "reuse",
      periodicSample: false,
    },
    {
      name: "motion unchanged without a guest when the motion gate is off",
      input: base({
        motionReason: "unchanged",
        motionGateEnabled: false,
        boxes: [],
        lastRealLlmAt: 500_000,
        now: 600_000,
      }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "motion unchanged with a guest in the zone",
      input: base({ motionReason: "unchanged", boxes: [box(0.35, 0.45, 0.8)] }),
      decision: "call_llm",
      periodicSample: false,
    },
    {
      name: "guest zone person",
      input: base({ boxes: [box(0.35, 0.35, 0.8)] }),
      decision: "call_llm",
      periodicSample: false,
    },
    {
      name: "empty inside sample interval",
      input: base({ lastRealLlmAt: 200_000, now: 500_000 }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "empty when sample is due",
      input: base({ lastRealLlmAt: 0, now: 1_000_000 }),
      decision: "call_llm",
      periodicSample: true,
    },
    {
      name: "daily cap blocks sample",
      input: base({
        lastRealLlmAt: 0,
        now: 1_000_000,
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 100_000 + index),
      }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "daily cap still allows an alert candidate",
      input: base({
        boxes: [box(0.35, 0.35, 0.9)],
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 100_000 + index),
      }),
      decision: "call_llm",
      periodicSample: false,
    },
    {
      name: "daily cap blocks staff-only person without a sample",
      input: base({
        zones: [guestRect, staffRect],
        boxes: [box(0.05, 0.05, 0.9)],
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 100_000 + index),
        lastRealLlmAt: 900_000,
        now: 1_000_000,
      }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "staff-only person uses the periodic sample when it is due",
      input: base({
        zones: [guestRect, staffRect],
        boxes: [box(0.05, 0.05, 0.9)],
        lastRealLlmAt: 0,
        now: 1_000_000,
      }),
      decision: "call_llm",
      periodicSample: true,
    },
    {
      name: "first frame without an LLM call is a sample",
      input: base({ lastRealLlmAt: undefined }),
      decision: "call_llm",
      periodicSample: true,
    },
    {
      name: "calls older than 24 hours do not count to the cap",
      input: base({
        boxes: [box(0.05, 0.05, 0.9)],
        zones: [guestRect, staffRect],
        now: 90_000_000,
        lastRealLlmAt: 89_000_000,
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 1_000 + index),
      }),
      decision: "call_llm",
      periodicSample: true,
    },
    {
      name: "guest box overlaps the zone but its centre is outside",
      input: base({ boxes: [box(0.22, 0.1, 0.9, 0.2, 0.3)], lastRealLlmAt: 100_000, now: 500_000 }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "staff-only box skips when the sample is not due",
      input: base({
        zones: [guestRect, staffRect],
        boxes: [box(0.22, 0.05, 0.35, 0.2, 0.3)],
        lastRealLlmAt: 100_000,
        now: 500_000,
      }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "low confidence box is ignored",
      input: base({
        boxes: [box(0.35, 0.35, 0.2)],
        lastRealLlmAt: 100_000,
        now: 500_000,
      }),
      decision: "skip_empty",
      periodicSample: false,
    },
  ];

  it.each(cases)("$name", ({ input, decision, periodicSample }) => {
    expect(decidePersonFilter(input)).toEqual({ decision, periodicSample });
  });
});

describe("personsInZone", () => {
  it("counts boxes with the centre in the zone and enough confidence", () => {
    const boxes = [box(0.35, 0.35, 0.9), box(0.45, 0.4, 0.6), box(0.35, 0.35, 0.3), box(0, 0, 0.9)];
    expect(personsInZone(boxes, guestRect.shape, 0.5)).toBe(2);
  });
});

describe("staffPersonsInZone", () => {
  it("counts overlapping boxes at the staff threshold", () => {
    const overlapping = box(0.22, 0.05, 0.35, 0.2, 0.3);
    expect(staffPersonsInZone([overlapping], staffRect.shape, 0.2)).toBe(1);
    expect(personsInZone([overlapping], staffRect.shape, 0.5)).toBe(0);
  });
});
