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

// Detector staff=0 frames in a row that clear staff without a teacher anchor.
const DETECTOR_EMPTY_FRAMES = 2;

// A confident LLM or local label is the teacher. A teacher staff=1 label anchors staff present
// until a teacher staff=0 label. One staff box or one confident staff=1 label marks staff present.
// Without the anchor, staff clears after DETECTOR_EMPTY_FRAMES detector staff=0 frames in a row.
export const observeStaff = (
  track: StaffTrack,
  { label, staffBoxPresent }: StaffFrameObservation,
  settings: StaffOccupancySettings,
): StaffTrack => {
  const confident = label !== undefined && label.confidence >= settings.minConfidence;
  if (confident && label.source !== "person_filter") {
    const occupied = label.persons >= 1;
    return { occupied, llmAnchored: occupied, detectorEmptyStreak: 0 };
  }
  if (staffBoxPresent || (confident && label.persons >= 1)) {
    return { ...track, occupied: true, detectorEmptyStreak: 0 };
  }
  if (track.llmAnchored || label?.source !== "person_filter" || label.persons >= 1) {
    return track;
  }
  const detectorEmptyStreak = track.detectorEmptyStreak + 1;
  return {
    ...track,
    detectorEmptyStreak,
    occupied: track.occupied && detectorEmptyStreak < DETECTOR_EMPTY_FRAMES,
  };
};
