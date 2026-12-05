import type { ZoneLabelObservation } from "./occupancy.ts";

// person_filter staff=0 is not an authoritative empty observation for occupancy.
export const PERSON_FILTER_EMPTY_CONFIDENCE = 0.2;

export type StaffLabelSource = "llm" | "person_filter" | "local" | undefined;

export type StaffOccupancySettings = {
  readonly minConfidence: number;
  readonly occupiedFrames: number;
  readonly staffEmptyFrames: number;
  readonly staffMemoryMs: number;
};

export type StaffOccupancyState = {
  readonly occupied: boolean;
  readonly since: number;
  readonly personStreak: number;
  readonly noStaffBoxStreak: number;
  readonly lastStaffSeenAt: number | undefined;
};

export type StaffFrameObservation = {
  readonly label: ZoneLabelObservation & { readonly source?: StaffLabelSource };
  readonly staffBoxPresent: boolean;
  readonly reused: boolean;
};

export const emptyStaffOccupancy = (since = 0): StaffOccupancyState => ({
  occupied: false,
  since,
  personStreak: 0,
  noStaffBoxStreak: 0,
  lastStaffSeenAt: undefined,
});

const setOccupied = (state: StaffOccupancyState, at: number): StaffOccupancyState => ({
  occupied: true,
  since: state.occupied ? state.since : at,
  personStreak: 0,
  noStaffBoxStreak: 0,
  lastStaffSeenAt: at,
});

const setEmptyFromBoxes = (state: StaffOccupancyState, at: number): StaffOccupancyState => ({
  occupied: false,
  since: at,
  personStreak: 0,
  noStaffBoxStreak: 0,
  lastStaffSeenAt: state.lastStaffSeenAt,
});

const setEmptyFromLlm = (at: number): StaffOccupancyState => ({
  occupied: false,
  since: at,
  personStreak: 0,
  noStaffBoxStreak: 0,
  lastStaffSeenAt: undefined,
});

export const staffEffectiveOccupied = (
  state: StaffOccupancyState,
  at: number,
  settings: StaffOccupancySettings,
): boolean => {
  if (state.occupied) {
    return true;
  }
  if (state.lastStaffSeenAt === undefined) {
    return false;
  }
  return at - state.lastStaffSeenAt < settings.staffMemoryMs;
};

const staffSeenOnFrame = (
  input: StaffFrameObservation,
  settings: StaffOccupancySettings,
): boolean => {
  const { label, staffBoxPresent } = input;
  if (staffBoxPresent) {
    return true;
  }
  if (label.confidence < settings.minConfidence) {
    return false;
  }
  if (label.persons < 1) {
    return false;
  }
  const source = label.source;
  if (source === "person_filter") {
    return true;
  }
  return source === "llm" || source === "local" || source === undefined;
};

const llmStaffEmpty = (input: StaffFrameObservation, settings: StaffOccupancySettings): boolean => {
  const source = input.label.source;
  if (source === "person_filter") {
    return false;
  }
  return (
    (source === "llm" || source === "local" || source === undefined) &&
    input.label.confidence >= settings.minConfidence &&
    input.label.persons < 1
  );
};

export const observeStaff = (
  state: StaffOccupancyState,
  input: StaffFrameObservation,
  settings: StaffOccupancySettings,
): StaffOccupancyState => {
  if (input.reused) {
    return state;
  }
  if (llmStaffEmpty(input, settings)) {
    return setEmptyFromLlm(input.label.at);
  }
  if (input.staffBoxPresent) {
    return setOccupied(state, input.label.at);
  }
  if (staffSeenOnFrame(input, settings)) {
    const personStreak = state.personStreak + 1;
    if (personStreak >= settings.occupiedFrames) {
      return setOccupied({ ...state, personStreak }, input.label.at);
    }
    return { ...state, personStreak };
  }
  if (!state.occupied) {
    return { ...state, personStreak: 0 };
  }
  const noStaffBoxStreak = input.staffBoxPresent ? 0 : state.noStaffBoxStreak + 1;
  if (noStaffBoxStreak >= settings.staffEmptyFrames) {
    return setEmptyFromBoxes({ ...state, noStaffBoxStreak }, input.label.at);
  }
  return { ...state, noStaffBoxStreak };
};
