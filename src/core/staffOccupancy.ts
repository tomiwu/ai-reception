import type { ZoneLabelObservation } from "./occupancy.ts";

// A person_filter staff=0 label gets this confidence. It is below minConfidence, so occupancy
// does not use it as an authoritative empty observation.
export const PERSON_FILTER_EMPTY_CONFIDENCE = 0.2;

export type StaffOccupancySettings = {
  readonly minConfidence: number;
};

export type StaffLabelObservation = ZoneLabelObservation & {
  readonly source?: "llm" | "person_filter" | "local" | undefined;
};

export type StaffFrameObservation = {
  // Undefined when the frame has no fresh staff label.
  readonly label: StaffLabelObservation | undefined;
  readonly staffBoxPresent: boolean;
};

// Staff presence is sticky. One staff box or one confident staff=1 label marks staff present.
// Only a confident staff=0 label from the LLM or the local classifier clears it.
// Person-filter misses and time alone never clear it.
export const observeStaff = (
  occupied: boolean,
  { label, staffBoxPresent }: StaffFrameObservation,
  settings: StaffOccupancySettings,
): boolean => {
  const confident = label !== undefined && label.confidence >= settings.minConfidence;
  if (confident && label.persons < 1 && label.source !== "person_filter") {
    return false;
  }
  return occupied || staffBoxPresent || (confident && label.persons >= 1);
};
