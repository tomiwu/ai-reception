import { describe, expect, it } from "vitest";
import {
  emptyStaffTrack,
  observeStaff,
  PERSON_FILTER_EMPTY_CONFIDENCE,
  type StaffFrameObservation,
  type StaffLabelObservation,
  type StaffTrack,
} from "../../src/core/staffOccupancy.ts";

const settings = { minConfidence: 0.5 };

const llm = (persons: number, at: number): StaffLabelObservation => ({
  persons,
  confidence: 0.95,
  at,
  source: "llm",
});

const local = (persons: number, at: number): StaffLabelObservation => ({
  ...llm(persons, at),
  source: "local",
});

const filter = (persons: number, at: number): StaffLabelObservation => ({
  persons,
  confidence: persons >= 1 ? 1 : PERSON_FILTER_EMPTY_CONFIDENCE,
  at,
  source: "person_filter",
});

const frame = (
  label: StaffLabelObservation | undefined,
  staffBoxPresent = false,
): StaffFrameObservation => ({ label, staffBoxPresent });

const run = (frames: ReadonlyArray<StaffFrameObservation>, start: StaffTrack = emptyStaffTrack()) =>
  frames.reduce((track, input) => observeStaff(track, input, settings), start);

describe("observeStaff", () => {
  it("marks staff present on one staff box or one confident staff=1 label", () => {
    expect(run([frame(llm(1, 0))]).occupied).toBe(true);
    expect(run([frame(filter(0, 0), true)]).occupied).toBe(true);
    expect(run([frame(filter(1, 0))]).occupied).toBe(true);
  });

  it("clears staff on a confident llm or local staff=0 label", () => {
    expect(run([frame(llm(0, 1000))], { ...emptyStaffTrack(), occupied: true }).occupied).toBe(
      false,
    );
    expect(run([frame(local(0, 1000))], { ...emptyStaffTrack(), occupied: true }).occupied).toBe(
      false,
    );
  });

  it("does not clear staff on person_filter staff=0 frames alone while llm is anchored", () => {
    const anchored = run([frame(llm(1, 0))]);
    const misses = [2000, 4000, 6000, 8000, 50_000, 600_000].map((at) => frame(filter(0, at)));
    expect(run(misses, anchored).occupied).toBe(true);
  });

  it("clears staff after two consecutive detector staff=0 frames when llm is not anchored", () => {
    const first = run([frame(filter(0, 0), false)]);
    expect(first.occupied).toBe(false);
    const second = run([frame(filter(0, 2000), false)], first);
    expect(second.occupied).toBe(false);
    const third = run([frame(filter(0, 4000), false)], { ...emptyStaffTrack(), occupied: true });
    expect(third.detectorEmptyStreak).toBe(1);
    expect(third.occupied).toBe(true);
    const fourth = run([frame(filter(0, 6000), false)], third);
    expect(fourth.occupied).toBe(false);
  });

  it("ignores low confidence labels and frames without a fresh staff label", () => {
    const lowLlm: StaffLabelObservation = { ...llm(1, 2000), confidence: 0.3 };
    expect(run([frame(lowLlm)]).occupied).toBe(false);
    expect(
      run([frame({ ...llm(0, 2000), confidence: 0.3 })], { ...emptyStaffTrack(), occupied: true })
        .occupied,
    ).toBe(true);
    expect(run([frame(undefined)], { ...emptyStaffTrack(), occupied: true }).occupied).toBe(true);
  });
});
