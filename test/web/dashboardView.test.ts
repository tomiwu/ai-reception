import { describe, expect, it } from "vitest";
import {
  DASHBOARD_EVENT_TIME_ZONE,
  formatEventTime,
  formatWaitMmSs,
  receptionStateUi,
  waitSecondsNow,
} from "../../src/web/dashboardView.ts";

describe("formatWaitMmSs", () => {
  it("formats zero", () => {
    expect(formatWaitMmSs(0)).toBe("00:00");
  });

  it("formats minutes and seconds", () => {
    expect(formatWaitMmSs(65)).toBe("01:05");
    expect(formatWaitMmSs(3599)).toBe("59:59");
  });

  it("shows 00:00 for a negative value", () => {
    expect(formatWaitMmSs(-5)).toBe("00:00");
  });
});

describe("waitSecondsNow", () => {
  it("adds the full seconds since the event to the server wait time", () => {
    expect(waitSecondsNow(30, 1_000, 1_000)).toBe(30);
    expect(waitSecondsNow(30, 1_000, 3_999)).toBe(32);
  });

  it("does not go below the server wait time", () => {
    expect(waitSecondsNow(30, 5_000, 1_000)).toBe(30);
  });
});

describe("receptionStateUi", () => {
  it("gives each state the label and colour from the issue", () => {
    expect(receptionStateUi).toEqual({
      EMPTY: { label: "Nobody at the desk", colour: "grey", pulse: false },
      STAFF_ONLY: { label: "Receptionist at the desk", colour: "blue", pulse: false },
      GUEST_WAITING: { label: "Guest waiting", colour: "red", pulse: true },
      SERVING: { label: "Guest being served", colour: "green", pulse: false },
    });
  });
});

describe("formatEventTime", () => {
  it("shows HH:MM:SS in Europe/Warsaw", () => {
    expect(DASHBOARD_EVENT_TIME_ZONE).toBe("Europe/Warsaw");
    // Summer: UTC+2.
    expect(formatEventTime(Date.UTC(2026, 5, 2, 10, 30, 45), DASHBOARD_EVENT_TIME_ZONE)).toBe(
      "12:30:45",
    );
    // Winter: UTC+1.
    expect(formatEventTime(Date.UTC(2026, 0, 2, 23, 5, 9), DASHBOARD_EVENT_TIME_ZONE)).toBe(
      "00:05:09",
    );
  });
});
