import type { ZoneLabelObservation } from "./occupancy.ts";

// A person_filter staff=0 label gets this confidence. It is below minConfidence, so occupancy
// does not use it as an authoritative empty observation.
export const PERSON_FILTER_EMPTY_CONFIDENCE = 0.2;

export type StaffOccupancySettings = {
  readonly minConfidence: number;
  // Consecutive fresh frames without a staff sighting that clear staff.
  readonly emptyFrames: number;
  // After the last staff sighting, staff counts as present for this time.
  readonly memoryMs: number;
};

export type StaffOccupancyState = {
  readonly occupied: boolean;
  readonly missStreak: number;
  readonly lastSeenAt: number | undefined;
};

export type StaffLabelObservation = ZoneLabelObservation & {
  readonly source?: "llm" | "person_filter" | "local" | undefined;
};

export type StaffFrameObservation = {
  // Undefined when the frame has no fresh staff label.
  readonly label: StaffLabelObservation | undefined;
  readonly staffBoxPresent: boolean;
  readonly at: number;
};

export const emptyStaffOccupancy = (): StaffOccupancyState => ({
  occupied: false,
  missStreak: 0,
  lastSeenAt: undefined,
});

export const staffEffectiveOccupied = (
  state: StaffOccupancyState,
  at: number,
  settings: StaffOccupancySettings,
): boolean =>
  state.occupied || (state.lastSeenAt !== undefined && at - state.lastSeenAt < settings.memoryMs);

export const observeStaff = (
  state: StaffOccupancyState,
  { label, staffBoxPresent, at }: StaffFrameObservation,
  settings: StaffOccupancySettings,
): StaffOccupancyState => {
  const confident = label !== undefined && label.confidence >= settings.minConfidence;
  // Only the LLM or the local classifier can say that the staff zone is empty.
  if (confident && label.persons < 1 && label.source !== "person_filter") {
    return emptyStaffOccupancy();
  }
  if (staffBoxPresent || (confident && label.persons >= 1)) {
    return { occupied: true, missStreak: 0, lastSeenAt: at };
  }
  if (!state.occupied || label === undefined) {
    return state;
  }
  const missStreak = state.missStreak + 1;
  return missStreak >= settings.emptyFrames
    ? { ...state, occupied: false, missStreak: 0 }
    : { ...state, missStreak };
};
