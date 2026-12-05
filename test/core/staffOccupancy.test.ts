import { describe, expect, it } from "vitest";
import {
  emptyStaffOccupancy,
  observeStaff,
  PERSON_FILTER_EMPTY_CONFIDENCE,
  type StaffFrameObservation,
  type StaffLabelObservation,
  type StaffOccupancySettings,
  type StaffOccupancyState,
  staffEffectiveOccupied,
} from "../../src/core/staffOccupancy.ts";

const settings: StaffOccupancySettings = { minConfidence: 0.5, emptyFrames: 4, memoryMs: 45_000 };

const llm = (persons: number, at: number): StaffLabelObservation => ({
  persons,
  confidence: 0.95,
  at,
  source: "llm",
});

const filter = (persons: number, at: number): StaffLabelObservation => ({
  persons,
  confidence: persons >= 1 ? 1 : PERSON_FILTER_EMPTY_CONFIDENCE,
  at,
  source: "person_filter",
});

const frame = (
  label: StaffLabelObservation,
  staffBoxPresent = false,
  reused = false,
): StaffFrameObservation => ({
  label: reused ? undefined : label,
  staffBoxPresent,
  at: label.at,
});

const run = (frames: ReadonlyArray<StaffFrameObservation>, state = emptyStaffOccupancy()) =>
  frames.reduce((track: StaffOccupancyState, input) => observeStaff(track, input, settings), state);

const seen = run([frame(llm(1, 0), true)]);

describe("observeStaff", () => {
  it("marks staff present on one staff box or one confident staff=1 label", () => {
    expect(seen).toEqual({ occupied: true, missStreak: 0, lastSeenAt: 0 });
    expect(run([frame(llm(1, 0))])).toEqual(seen);
    expect(run([frame(filter(0, 0), true)])).toEqual(seen);
  });

  it("clears staff and memory on a confident llm staff=0 label", () => {
    const state = run([frame(llm(0, 1000))], seen);
    expect(state).toEqual(emptyStaffOccupancy());
    expect(staffEffectiveOccupied(state, 1000, settings)).toBe(false);
  });

  it("does not clear staff on person_filter staff=0 frames alone", () => {
    const state = run(
      [2000, 4000, 6000, 8000, 50_000].map((at) => frame(filter(0, at))),
      seen,
    );
    expect(state.occupied).toBe(true);
    expect(staffEffectiveOccupied(state, 50_000, settings)).toBe(true);
  });

  it("refreshes staff on an llm staff=1 label between detector misses", () => {
    const state = run(
      [
        frame(filter(0, 2000)),
        frame(filter(0, 4000)),
        frame(filter(0, 6000)),
        frame(llm(1, 8000)),
        frame(filter(0, 10_000)),
      ],
      seen,
    );
    expect(state).toEqual({ occupied: true, missStreak: 0, lastSeenAt: 8000 });
  });

  it("ignores low confidence labels and frames without a fresh staff label", () => {
    const lowLlm: StaffLabelObservation = { ...llm(1, 2000), confidence: 0.3 };
    expect(run([frame(lowLlm)])).toEqual(emptyStaffOccupancy());
    expect(run([frame(llm(0, 2000), false, true)], seen)).toEqual(seen);
  });
});
