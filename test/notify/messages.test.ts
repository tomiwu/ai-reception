import { describe, expect, it } from "@effect/vitest";
import {
  editMessageText,
  formatClockTime,
  formatWaitedDuration,
  reminderMessageText,
  waitMessageText,
} from "../../src/notify/messages.ts";

describe("notify messages", () => {
  it("formats wait and reminder text", () => {
    const startedAt = Date.UTC(2026, 10, 29, 11, 3, 5);
    expect(waitMessageText(startedAt, "UTC")).toBe(
      "Guest waiting at the reception (since 11:03:05).",
    );
    expect(reminderMessageText(2, 5, 130)).toBe("Reminder 2/5: guest still waiting (2 min 10 s).");
    expect(formatWaitedDuration(65)).toBe("1 min 5 s");
    expect(formatClockTime(Date.UTC(2026, 10, 29, 11, 4, 10), "UTC")).toBe("11:04:10");
    expect(
      editMessageText(
        { _tag: "Coming", name: "Owner", atMillis: Date.UTC(2026, 10, 29, 11, 4, 10) },
        "UTC",
      ),
    ).toBe("Coming: Owner (11:04:10).");
    expect(editMessageText({ _tag: "GuestLeft", waitedSeconds: 65 }, "UTC")).toBe(
      "Guest left (waited 1 min 5 s).",
    );
    expect(editMessageText({ _tag: "CameraUnavailable" }, "UTC")).toBe("Camera not available.");
    expect(editMessageText({ _tag: "FalseAlarm" }, "UTC")).toBe("Marked as false alarm.");
    expect(editMessageText({ _tag: "Serving", waitedSeconds: 45 }, "UTC")).toBe(
      "Serving (waited 45 s).",
    );
  });
});
