import { describe, expect, it } from "vitest";
import {
  observeStaff,
  PERSON_FILTER_EMPTY_CONFIDENCE,
  type StaffFrameObservation,
  type StaffLabelObservation,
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

const run = (frames: ReadonlyArray<StaffFrameObservation>, occupied = false) =>
  frames.reduce((track, input) => observeStaff(track, input, settings), occupied);

describe("observeStaff", () => {
  it("marks staff present on one staff box or one confident staff=1 label", () => {
    expect(run([frame(llm(1, 0))])).toBe(true);
    expect(run([frame(filter(0, 0), true)])).toBe(true);
    expect(run([frame(filter(1, 0))])).toBe(true);
  });

  it("clears staff on a confident llm or local staff=0 label", () => {
    expect(run([frame(llm(0, 1000))], true)).toBe(false);
    expect(run([frame(local(0, 1000))], true)).toBe(false);
  });

  it("does not clear staff on person_filter staff=0 frames alone, however long", () => {
    const misses = [2000, 4000, 6000, 8000, 50_000, 600_000].map((at) => frame(filter(0, at)));
    expect(run(misses, true)).toBe(true);
  });

  it("ignores low confidence labels and frames without a fresh staff label", () => {
    const lowLlm: StaffLabelObservation = { ...llm(1, 2000), confidence: 0.3 };
    expect(run([frame(lowLlm)])).toBe(false);
    expect(run([frame({ ...llm(0, 2000), confidence: 0.3 })], true)).toBe(true);
    expect(run([frame(undefined)], true)).toBe(true);
  });
});
