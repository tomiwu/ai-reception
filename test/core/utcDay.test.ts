import { describe, expect, it } from "vitest";
import { utcDayKey, utcDayStart } from "../../src/core/utcDay.ts";

describe("utc day", () => {
  it("parses a day to its start and back", () => {
    const at = utcDayStart("2026-03-04");
    expect(at).toBe(Date.UTC(2026, 2, 4));
    expect(utcDayKey(at ?? 0)).toBe("2026-03-04");
  });

  it("gives undefined for a bad text or a day that does not exist", () => {
    expect(utcDayStart("2026-3-4")).toBeUndefined();
    expect(utcDayStart("2026-02-30")).toBeUndefined();
    expect(utcDayStart("2026-13-01")).toBeUndefined();
    expect(utcDayStart("yesterday")).toBeUndefined();
  });
});
