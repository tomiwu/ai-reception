import { describe, expect, it } from "vitest";
import {
  decidePersonFilter,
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
  boxes: [],
  zones: [guestRect],
  minConfidence: 0.5,
  staffMinConfidence: 0.3,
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

describe("decidePersonFilter", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly input: PersonFilterInput;
    readonly decision: "call_llm" | "reuse" | "skip_empty";
    readonly periodicSample: boolean;
  }> = [
    {
      name: "motion unchanged without a guest",
      input: base({ motionReason: "unchanged", boxes: [] }),
      decision: "reuse",
      periodicSample: false,
    },
    {
      name: "motion unchanged with a guest in the zone",
      input: base({ motionReason: "unchanged", boxes: [box(0.45, 0.45, 0.8)] }),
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
      name: "daily cap still allows guest person",
      input: base({
        boxes: [box(0.35, 0.35, 0.9)],
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 100_000 + index),
      }),
      decision: "call_llm",
      periodicSample: false,
    },
    {
      name: "daily cap blocks staff-only person",
      input: base({
        zones: [guestRect, staffRect],
        boxes: [box(0.05, 0.05, 0.9)],
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 100_000 + index),
      }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "staff-only person under the cap",
      input: base({ zones: [guestRect, staffRect], boxes: [box(0.05, 0.05, 0.9)] }),
      decision: "call_llm",
      periodicSample: false,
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
        lastRealLlmAt: 89_900_000,
        llmCallTimes: Array.from({ length: 500 }, (_, index) => 1_000 + index),
      }),
      decision: "call_llm",
      periodicSample: false,
    },
    {
      name: "guest box overlaps the zone but its centre is outside",
      input: base({ boxes: [box(0.22, 0.1, 0.9, 0.2, 0.3)], lastRealLlmAt: 100_000, now: 500_000 }),
      decision: "skip_empty",
      periodicSample: false,
    },
    {
      name: "staff box overlaps the staff zone below the guest centre rule",
      input: base({
        zones: [guestRect, staffRect],
        boxes: [box(0.22, 0.05, 0.35, 0.2, 0.3)],
        lastRealLlmAt: 100_000,
        now: 500_000,
      }),
      decision: "call_llm",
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
    expect(staffPersonsInZone([overlapping], staffRect.shape, 0.3)).toBe(1);
    expect(personsInZone([overlapping], staffRect.shape, 0.5)).toBe(0);
  });
});
