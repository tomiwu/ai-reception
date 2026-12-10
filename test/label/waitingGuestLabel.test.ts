import { describe, expect, it } from "vitest";
import { emptyZoneTrack, observe } from "../../src/core/occupancy.ts";
import { emptyStaffTrack, observeStaff } from "../../src/core/staffOccupancy.ts";
import { type Command, step, type VisitState } from "../../src/core/visit.ts";
import {
  GEMINI_INSTRUCTION,
  GEMINI_PROMPT_VERSION_ID,
} from "../../src/label/gemini/GeminiLabeler.ts";

const visitSettings = {
  waitMs: 10_000,
  visitGoneMs: 15_000,
  reopenCooldownMs: 120_000,
  reminderMs: 60_000,
  maxReminders: 5,
};
const occupancySettings = { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 };

// Gives the same Gemini labels each second for 20 seconds. Returns the visit commands.
const commandsFor = (guestPersons: number, staffPersons: number): ReadonlyArray<Command> => {
  let guest = emptyZoneTrack();
  let staff = emptyStaffTrack();
  let state: VisitState = { _tag: "Idle" };
  const commands: Array<Command> = [];
  for (let at = 0; at <= 20_000; at += 1_000) {
    guest = observe(guest, { persons: guestPersons, confidence: 0.9, at }, occupancySettings);
    staff = observeStaff(
      staff,
      {
        label: { persons: staffPersons, confidence: 0.9, at, source: "llm" },
        staffBoxPresent: false,
      },
      { minConfidence: 0.5 },
    );
    const result = step(visitSettings, state, {
      _tag: "Occupancy",
      guest: guest.occupied,
      staff: staff.occupied,
      at,
    });
    state = result.state;
    commands.push(...result.commands);
  }
  return commands;
};

const waitMessages = (commands: ReadonlyArray<Command>) =>
  commands.filter((command) => command._tag === "SendWaitMessage");

describe("waiting guest label prompt", () => {
  it("defines a guest as a person who waits for service at the counter", () => {
    expect(GEMINI_INSTRUCTION).toContain(
      "count only waiting guests: persons who wait for service at the reception counter",
    );
  });

  it("excludes passers-by, QR-stand photos and phone use away from the counter", () => {
    expect(GEMINI_INSTRUCTION).toContain(
      "Do not count passers-by, persons who photograph a QR stand, or persons who look at a phone away from the counter.",
    );
  });

  it("keeps the staff-zone rule and counts only real persons", () => {
    expect(GEMINI_INSTRUCTION).toContain("behind a counter or at a desk");
    expect(GEMINI_INSTRUCTION).toContain("not pictures, reflections or mannequins");
  });

  it("has a short hex prompt version id", () => {
    expect(GEMINI_PROMPT_VERSION_ID).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("waiting guest labels in the visit machine", () => {
  it("alerts when a waiting guest stands at an empty desk", () => {
    expect(waitMessages(commandsFor(1, 0))).toHaveLength(1);
  });

  it("does not alert when staff is present", () => {
    expect(waitMessages(commandsFor(1, 1))).toEqual([]);
  });

  it("does not alert when the guest zone has no waiting guest", () => {
    expect(waitMessages(commandsFor(0, 0))).toEqual([]);
  });
});
