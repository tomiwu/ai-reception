import { describe, expect, it } from "vitest";
import { decideAlertOutcome, type OutcomeEvent } from "../../src/core/alertOutcome.ts";
import { defaultOutcomeWeightCurve } from "../../src/core/feedback.ts";

const WINDOW_MS = 300_000;
const curve = defaultOutcomeWeightCurve(300);
const alertStart = 1_000_000;

const decide = (events: ReadonlyArray<OutcomeEvent>) =>
  decideAlertOutcome({
    alertStartAt: alertStart,
    windowMs: WINDOW_MS,
    weightCurve: curve,
    events,
  });

describe("decideAlertOutcome", () => {
  it("is useful when the staff zone gets occupied within the window", () => {
    const result = decide([
      { kind: "occupancy", at: alertStart + 30_000, guest: true, staff: true },
    ]);
    expect(result).toEqual({
      tag: "useful",
      staffArrivalSeconds: 30,
      weight: 1,
    });
  });

  it("is useful when the state becomes SERVING within the window", () => {
    const result = decide([{ kind: "state", at: alertStart + 45_000, state: "SERVING" }]);
    expect(result).toEqual({
      tag: "useful",
      staffArrivalSeconds: 45,
      weight: 1,
    });
  });

  it("is missed when the guest zone becomes empty with no staff", () => {
    const result = decide([
      { kind: "occupancy", at: alertStart + 20_000, guest: false, staff: false },
    ]);
    expect(result).toEqual({ tag: "missed" });
  });

  it("is unknown after the window ends with no staff and no guest leave", () => {
    const result = decide([
      { kind: "occupancy", at: alertStart + 10_000, guest: true, staff: false },
      { kind: "window_end", at: alertStart + WINDOW_MS },
    ]);
    expect(result).toEqual({ tag: "unknown" });
  });

  it("skips implicit outcome when false_alert comes first", () => {
    const result = decide([
      { kind: "explicit", at: alertStart + 5_000, action: "false_alert" },
      { kind: "occupancy", at: alertStart + 40_000, guest: true, staff: true },
    ]);
    expect(result).toEqual({ tag: "skipped", reason: "false_alert" });
  });

  it("lowers weight for a late staff arrival", () => {
    const result = decide([
      { kind: "occupancy", at: alertStart + 180_000, guest: true, staff: true },
    ]);
    expect(result).toEqual({
      tag: "useful",
      staffArrivalSeconds: 180,
      weight: 0.6,
    });
  });
});
