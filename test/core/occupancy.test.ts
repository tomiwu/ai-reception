import { describe, expect, it } from "vitest";
import {
  emptyZoneTrack,
  observe,
  type OccupancySettings,
  type ZoneLabelObservation,
} from "../../src/core/occupancy.ts";

const settings: OccupancySettings = {
  occupiedFrames: 2,
  emptyFrames: 2,
  minConfidence: 0.5,
};

const person = (at: number, persons = 1): ZoneLabelObservation => ({
  persons,
  confidence: 0.9,
  at,
});

const empty = (at: number): ZoneLabelObservation => ({
  persons: 0,
  confidence: 0.9,
  at,
});

const lowConfidence = (at: number, persons: number): ZoneLabelObservation => ({
  persons,
  confidence: 0.2,
  at,
});

describe("observe", () => {
  it("stays empty until OCCUPIED_FRAMES person labels in a row", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, person(1), settings);
    expect(track.occupied).toBe(false);
    track = observe(track, person(2, 3), settings);
    expect(track.occupied).toBe(true);
    expect(track.since).toBe(2);
  });

  it("keeps since while the zone stays occupied", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, person(1), settings);
    track = observe(track, person(2), settings);
    track = observe(track, person(3), settings);
    track = observe(track, empty(4), settings);
    track = observe(track, person(5), settings);
    expect(track.occupied).toBe(true);
    expect(track.since).toBe(2);
  });

  it("does not count a low confidence person label", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, lowConfidence(1, 1), settings);
    track = observe(track, lowConfidence(2, 1), settings);
    expect(track).toEqual(emptyZoneTrack(0));
  });

  it("one empty label resets the person streak", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, person(1), settings);
    track = observe(track, empty(2), settings);
    track = observe(track, person(3), settings);
    expect(track.occupied).toBe(false);
    track = observe(track, person(4), settings);
    expect(track.occupied).toBe(true);
    expect(track.since).toBe(4);
  });

  it("becomes empty after EMPTY_FRAMES empty labels in a row", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, person(1), settings);
    track = observe(track, person(2), settings);
    track = observe(track, empty(3), settings);
    expect(track.occupied).toBe(true);
    track = observe(track, empty(4), settings);
    expect(track.occupied).toBe(false);
    expect(track.since).toBe(4);
  });

  it("ignores labels under MIN_CONFIDENCE", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, person(1), settings);
    track = observe(track, lowConfidence(2, 0), settings);
    expect(track.personStreak).toBe(1);
    track = observe(track, person(3), settings);
    expect(track.occupied).toBe(true);
  });

  it("keeps occupied when a low confidence label disagrees", () => {
    let track = emptyZoneTrack(0);
    track = observe(track, person(1), settings);
    track = observe(track, person(2), settings);
    track = observe(track, lowConfidence(3, 0), settings);
    track = observe(track, empty(4), settings);
    expect(track.occupied).toBe(true);
    expect(track.emptyStreak).toBe(1);
  });
});
