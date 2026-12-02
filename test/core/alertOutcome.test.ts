import { describe, expect, it } from "vitest";
import {
  decideAlertOutcome,
  type OutcomeDecision,
  type OutcomeEvent,
} from "../../src/core/alertOutcome.ts";
import { outcomeWeight } from "../../src/core/feedback.ts";

const WINDOW_MS = 300_000;
const curve = { windowSeconds: 300, fullSeconds: 60, minWeight: 0.2 };
const start = 1_000_000;

const occupancy = (seconds: number, guest: boolean, staff: boolean): OutcomeEvent => ({
  kind: "occupancy",
  at: start + seconds * 1_000,
  guest,
  staff,
});

const cases: ReadonlyArray<{
  readonly name: string;
  readonly events: ReadonlyArray<OutcomeEvent>;
  readonly expected: OutcomeDecision;
}> = [
  {
    name: "useful by staff zone",
    events: [occupancy(30, true, true)],
    expected: { tag: "useful", staffArrivalSeconds: 30, weight: 1 },
  },
  {
    name: "useful by SERVING",
    events: [{ kind: "state", at: start + 45_000, state: "SERVING" }],
    expected: { tag: "useful", staffArrivalSeconds: 45, weight: 1 },
  },
  {
    name: "useful with a low weight for a late staff arrival",
    events: [occupancy(180, true, true)],
    expected: { tag: "useful", staffArrivalSeconds: 180, weight: 0.6 },
  },
  {
    name: "missed when the guest zone gets empty with no staff",
    events: [occupancy(20, false, false), occupancy(40, true, true)],
    expected: { tag: "missed" },
  },
  {
    name: "unknown at the window end",
    events: [occupancy(10, true, false), { kind: "window_end", at: start + WINDOW_MS }],
    expected: { tag: "unknown" },
  },
  {
    name: "pending before the window end",
    events: [occupancy(10, true, false)],
    expected: { tag: "pending" },
  },
  {
    name: "staff after the window end does not count",
    events: [occupancy(301, true, true)],
    expected: { tag: "pending" },
  },
  {
    name: "skipped after an explicit false_alert before the outcome",
    events: [
      occupancy(40, true, true),
      { kind: "explicit", at: start + 5_000, action: "false_alert" },
    ],
    expected: { tag: "skipped" },
  },
  {
    name: "an explicit false_alert after the outcome changes nothing",
    events: [
      occupancy(40, true, true),
      { kind: "explicit", at: start + 50_000, action: "false_alert" },
    ],
    expected: { tag: "useful", staffArrivalSeconds: 40, weight: 1 },
  },
  {
    name: "other explicit answers change nothing",
    events: [
      { kind: "explicit", at: start + 5_000, action: "coming" },
      occupancy(20, false, false),
    ],
    expected: { tag: "missed" },
  },
];

describe("decideAlertOutcome", () => {
  it.each(cases)("$name", ({ events, expected }) => {
    expect(
      decideAlertOutcome({ alertStartAt: start, windowMs: WINDOW_MS, weightCurve: curve, events }),
    ).toEqual(expected);
  });
});

describe("outcomeWeight", () => {
  it.each([
    [0, 1],
    [60, 1],
    [180, 0.6],
    [300, 0.2],
    [400, 0.2],
  ])("gives weight %d s -> %d", (seconds, weight) => {
    expect(outcomeWeight(seconds, curve)).toBeCloseTo(weight);
  });
});
