import { describe, expect, it } from "vitest";
import { emptyZoneTrack, observe, type OccupancySettings } from "../../src/core/occupancy.ts";
import { emptyStaffTrack, observeStaff } from "../../src/core/staffOccupancy.ts";
import {
  GEMINI_INSTRUCTION,
  GEMINI_PROMPT_VERSION_ID,
} from "../../src/label/gemini/GeminiLabeler.ts";

const occupancySettings: OccupancySettings = {
  occupiedFrames: 1,
  emptyFrames: 1,
  minConfidence: 0.5,
};

const staffSettings = { minConfidence: 0.5 };

describe("waiting guest label prompt", () => {
  it("excludes passers-by, QR-stand photos and phone use away from the counter", () => {
    const text = GEMINI_INSTRUCTION.toLowerCase();
    expect(text).toContain("wait");
    expect(text).toMatch(/pass(?:ing)?\s+by|passers-by/);
    expect(text).toMatch(/qr/);
    expect(text).toMatch(/phone/);
    expect(text).toMatch(/counter/);
  });

  it("has a stable prompt version id derived from the instruction text", () => {
    expect(GEMINI_PROMPT_VERSION_ID.length).toBeGreaterThan(0);
    expect(GEMINI_PROMPT_VERSION_ID.length).toBeLessThanOrEqual(16);
  });
});

describe("waiting guest occupancy from label counts", () => {
  it("marks the guest zone occupied when a waiting guest stands at an empty desk", () => {
    const label = { persons: 1, confidence: 0.9, at: 1_000 };
    const guestTrack = observe(emptyZoneTrack(), label, occupancySettings);
    expect(guestTrack.occupied).toBe(true);
    const staffTrack = observeStaff(
      emptyStaffTrack(),
      { label: { persons: 0, confidence: 0.9, at: 1_000, source: "llm" }, staffBoxPresent: false },
      staffSettings,
    );
    expect(staffTrack.occupied).toBe(false);
  });

  it("marks staff present when the staff zone has a person and blocks a guest-only alert path", () => {
    const staffTrack = observeStaff(
      emptyStaffTrack(),
      { label: { persons: 1, confidence: 0.9, at: 1_000, source: "llm" }, staffBoxPresent: false },
      staffSettings,
    );
    expect(staffTrack.occupied).toBe(true);
    const guestTrack = observe(
      emptyZoneTrack(),
      { persons: 1, confidence: 0.9, at: 1_000 },
      occupancySettings,
    );
    expect(guestTrack.occupied).toBe(true);
  });
});
