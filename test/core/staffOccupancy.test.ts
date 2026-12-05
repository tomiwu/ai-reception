import { describe, expect, it } from "vitest";
import {
  emptyStaffOccupancy,
  observeStaff,
  PERSON_FILTER_EMPTY_CONFIDENCE,
  staffEffectiveOccupied,
  type StaffFrameObservation,
  type StaffOccupancySettings,
} from "../../src/core/staffOccupancy.ts";

const settings: StaffOccupancySettings = {
  minConfidence: 0.5,
  occupiedFrames: 2,
  staffEmptyFrames: 4,
  staffMemoryMs: 45_000,
};

const llm = (persons: number, at: number, confidence = 0.95): StaffFrameObservation["label"] => ({
  persons,
  confidence,
  at,
  source: "llm",
});

const filter = (persons: number, at: number): StaffFrameObservation["label"] => ({
  persons,
  confidence: persons >= 1 ? 1 : PERSON_FILTER_EMPTY_CONFIDENCE,
  at,
  source: "person_filter",
});

const frame = (
  label: StaffFrameObservation["label"],
  staffBoxPresent: boolean,
  reused = false,
): StaffFrameObservation => ({ label, staffBoxPresent, reused });

const step = (
  state: ReturnType<typeof emptyStaffOccupancy>,
  observations: StaffFrameObservation[],
) => observations.reduce((track, input) => observeStaff(track, input, settings), state);

describe("observeStaff", () => {
  it("clears on a confident llm staff=0 label", () => {
    let state = emptyStaffOccupancy();
    state = observeStaff(state, frame(llm(1, 0), true), settings);
    state = observeStaff(state, frame(llm(1, 500), true), settings);
    state = observeStaff(state, frame(llm(0, 1000), false), settings);
    expect(state.occupied).toBe(false);
    expect(staffEffectiveOccupied(state, 1000, settings)).toBe(false);
  });

  it("does not clear staff on person_filter staff=0 alone", () => {
    const state = step(emptyStaffOccupancy(), [
      frame(llm(1, 0), true),
      frame(llm(1, 1000), true),
      frame(filter(0, 2000), false),
      frame(filter(0, 4000), false),
      frame(filter(0, 6000), false),
    ]);
    expect(state.occupied).toBe(true);
  });

  it("clears after N fresh frames without a staff box", () => {
    const state = step(emptyStaffOccupancy(), [
      frame(llm(1, 0), true),
      frame(llm(1, 1000), true),
      frame(filter(0, 2000), false),
      frame(filter(0, 4000), false),
      frame(filter(0, 6000), false),
      frame(filter(0, 8000), false),
    ]);
    expect(state.occupied).toBe(false);
    expect(state.since).toBe(8000);
  });

  it("applies staff memory after a box-miss clear", () => {
    const state = step(emptyStaffOccupancy(), [
      frame(llm(1, 0), true),
      frame(llm(1, 1000), true),
      frame(filter(0, 2000), false),
      frame(filter(0, 4000), false),
      frame(filter(0, 6000), false),
      frame(filter(0, 8000), false),
    ]);
    expect(state.occupied).toBe(false);
    expect(staffEffectiveOccupied(state, 20_000, settings)).toBe(true);
    expect(staffEffectiveOccupied(state, 50_000, settings)).toBe(false);
  });

  it("ignores reused labels", () => {
    let state = emptyStaffOccupancy();
    state = observeStaff(state, frame(llm(1, 0), true), settings);
    state = observeStaff(state, frame(llm(1, 500), true), settings);
    state = observeStaff(state, frame(llm(0, 2000), false, true), settings);
    expect(state.occupied).toBe(true);
  });
});
