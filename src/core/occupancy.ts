export type OccupancySettings = {
  readonly occupiedFrames: number;
  readonly emptyFrames: number;
  readonly minConfidence: number;
};

export type ZoneLabelObservation = {
  readonly persons: number;
  readonly confidence: number;
  readonly at: number;
};

export type ZoneTrack = {
  readonly occupied: boolean;
  readonly since: number;
  readonly personStreak: number;
  readonly emptyStreak: number;
};

export type OccupancyChange = "occupied" | "empty";

export const emptyZoneTrack = (since = 0): ZoneTrack => ({
  occupied: false,
  since,
  personStreak: 0,
  emptyStreak: 0,
});

const isPerson = (
  label: ZoneLabelObservation,
  settings: OccupancySettings,
): boolean | undefined => {
  if (label.confidence < settings.minConfidence) {
    return undefined;
  }
  if (label.persons >= 1) {
    return true;
  }
  return false;
};

export const observe = (
  track: ZoneTrack,
  label: ZoneLabelObservation,
  settings: OccupancySettings,
): ZoneTrack => {
  const person = isPerson(label, settings);
  if (person === undefined) {
    return track;
  }
  if (person) {
    const personStreak = track.personStreak + 1;
    const emptyStreak = 0;
    if (!track.occupied && personStreak >= settings.occupiedFrames) {
      return { occupied: true, since: label.at, personStreak, emptyStreak };
    }
    return { ...track, personStreak, emptyStreak };
  }
  const emptyStreak = track.emptyStreak + 1;
  const personStreak = 0;
  if (track.occupied && emptyStreak >= settings.emptyFrames) {
    return { occupied: false, since: label.at, personStreak, emptyStreak };
  }
  return { ...track, personStreak, emptyStreak };
};

export const occupancyChange = (
  before: ZoneTrack,
  after: ZoneTrack,
): OccupancyChange | undefined => {
  if (before.occupied === after.occupied) {
    return undefined;
  }
  return after.occupied ? "occupied" : "empty";
};
