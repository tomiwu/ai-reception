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

export type StaffTrack = {
  readonly occupied: boolean;
  readonly llmAnchored: boolean;
  readonly detectorEmptyStreak: number;
};

export const emptyStaffTrack = (): StaffTrack => ({
  occupied: false,
  llmAnchored: false,
  detectorEmptyStreak: 0,
});

const isTeacherLabel = (
  label: StaffLabelObservation,
  settings: StaffOccupancySettings,
): boolean => {
  if (label.source === "person_filter") {
    return false;
  }
  return label.confidence >= settings.minConfidence;
};

// Staff presence is sticky after a teacher staff=1 label until a teacher staff=0 label.
// One staff box or one confident staff=1 label marks staff present.
// Staff clears on two consecutive detector staff=0 frames when the teacher anchor is off.
export const observeStaff = (
  track: StaffTrack,
  { label, staffBoxPresent }: StaffFrameObservation,
  settings: StaffOccupancySettings,
): StaffTrack => {
  const confident = label !== undefined && label.confidence >= settings.minConfidence;
  if (label !== undefined && isTeacherLabel(label, settings) && label.persons >= 1) {
    return { occupied: true, llmAnchored: true, detectorEmptyStreak: 0 };
  }
  if (label !== undefined && isTeacherLabel(label, settings) && label.persons < 1) {
    return { occupied: false, llmAnchored: false, detectorEmptyStreak: 0 };
  }
  if (staffBoxPresent || (confident && label !== undefined && label.persons >= 1)) {
    return { ...track, occupied: true, detectorEmptyStreak: 0 };
  }
  if (track.llmAnchored) {
    return { ...track, occupied: true, detectorEmptyStreak: 0 };
  }
  const detectorSaysEmpty =
    !staffBoxPresent &&
    label !== undefined &&
    label.source === "person_filter" &&
    label.persons < 1;
  if (!detectorSaysEmpty) {
    return track;
  }
  const detectorEmptyStreak = track.detectorEmptyStreak + 1;
  return {
    ...track,
    detectorEmptyStreak,
    occupied: detectorEmptyStreak >= 2 ? false : track.occupied,
  };
};
