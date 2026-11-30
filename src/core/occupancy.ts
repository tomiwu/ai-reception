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

export const isConfident = (label: ZoneLabelObservation, settings: OccupancySettings): boolean =>
  label.confidence >= settings.minConfidence;

export const observe = (
  track: ZoneTrack,
  label: ZoneLabelObservation,
  settings: OccupancySettings,
): ZoneTrack => {
  if (!isConfident(label, settings)) {
    return track;
  }
  const person = label.persons >= 1;
  const personStreak = person ? track.personStreak + 1 : 0;
  const emptyStreak = person ? 0 : track.emptyStreak + 1;
  const occupied = track.occupied
    ? emptyStreak < settings.emptyFrames
    : personStreak >= settings.occupiedFrames;
  const since = occupied === track.occupied ? track.since : label.at;
  return { occupied, since, personStreak, emptyStreak };
};
