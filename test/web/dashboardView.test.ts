import { describe, expect, it } from "vitest";
import type { ReceptionState } from "../../src/core/receptionState.ts";
import {
  DASHBOARD_EVENT_TIME_ZONE,
  DASHBOARD_RECENT_LIMIT,
  formatDashboardEventTime,
  formatWaitMmSs,
  receptionStateUi,
} from "../../src/web/dashboardView.ts";

const states: ReadonlyArray<ReceptionState> = ["EMPTY", "STAFF_ONLY", "GUEST_WAITING", "SERVING"];

describe("formatWaitMmSs", () => {
  it("formats zero", () => {
    expect(formatWaitMmSs(0)).toBe("00:00");
  });

  it("formats minutes and seconds", () => {
    expect(formatWaitMmSs(65)).toBe("01:05");
    expect(formatWaitMmSs(3599)).toBe("59:59");
  });
});

describe("receptionStateUi", () => {
  it("has a label and colour class for every state", () => {
    for (const state of states) {
      const ui = receptionStateUi[state];
      expect(ui.label.length).toBeGreaterThan(0);
      expect(ui.className.length).toBeGreaterThan(0);
    }
  });

  it("uses distinct classes per state", () => {
    const classes = new Set(states.map((state) => receptionStateUi[state].className));
    expect(classes.size).toBe(4);
  });
});

describe("formatDashboardEventTime", () => {
  it("uses Europe/Warsaw", () => {
    const text = formatDashboardEventTime(
      Date.UTC(2026, 5, 2, 10, 30, 45),
      DASHBOARD_EVENT_TIME_ZONE,
    );
    expect(text).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(DASHBOARD_EVENT_TIME_ZONE).toBe("Europe/Warsaw");
  });
});

describe("DASHBOARD_RECENT_LIMIT", () => {
  it("is 20", () => {
    expect(DASHBOARD_RECENT_LIMIT).toBe(20);
  });
});
