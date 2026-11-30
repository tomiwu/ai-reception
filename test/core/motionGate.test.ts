import { describe, expect, it } from "vitest";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import {
  decide,
  emptyGateState,
  remember,
  type GateState,
  type MotionGateSettings,
  thumbnailDifference,
} from "../../src/core/motionGate.ts";

const settings: MotionGateSettings = {
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
};

const thumb = (fill: number, size = 32 * 32): Uint8Array => {
  const data = new Uint8Array(size);
  data.fill(fill);
  return data;
};

const crop = (zone: "guest" | "staff", thumbnail: Uint8Array, at = 0): ZoneCrop => ({
  zone,
  jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  thumbnail,
  width: 10,
  height: 10,
  at,
});

describe("thumbnailDifference", () => {
  it.each([
    { a: thumb(10), b: thumb(10), expected: 0 },
    { a: thumb(0), b: thumb(20), expected: 20 },
    { a: thumb(100), b: thumb(106), expected: 6 },
    { a: thumb(5), b: new Uint8Array(16), expected: Number.POSITIVE_INFINITY },
    { a: new Uint8Array(0), b: new Uint8Array(0), expected: 0 },
  ])("mean absolute difference is $expected", ({ a, b, expected }) => {
    expect(thumbnailDifference(a, b)).toBe(expected);
  });
});

describe("motion gate decide", () => {
  const ageMs = settings.maxLabelAgeSeconds * 1_000;

  it.each([
    {
      name: "first zone",
      state: emptyGateState(),
      crops: [crop("guest", thumb(1))],
      now: 1_000,
      expected: { call: true, reason: "first" as const },
    },
    {
      name: "unchanged",
      state: remember(emptyGateState(), [crop("guest", thumb(5))], 0),
      crops: [crop("guest", thumb(5))],
      now: 1_000,
      expected: { call: false, reason: "unchanged" as const },
    },
    {
      name: "changed over threshold",
      state: remember(emptyGateState(), [crop("guest", thumb(0))], 0),
      crops: [crop("guest", thumb(10))],
      now: 1_000,
      expected: { call: true, reason: "changed" as const },
    },
    {
      name: "below threshold change",
      state: remember(emptyGateState(), [crop("guest", thumb(0))], 0),
      crops: [crop("guest", thumb(5))],
      now: 1_000,
      expected: { call: false, reason: "unchanged" as const },
    },
    {
      name: "too old label",
      state: remember(emptyGateState(), [crop("guest", thumb(0))], 0),
      crops: [crop("guest", thumb(0))],
      now: ageMs + 1,
      expected: { call: true, reason: "too_old" as const },
    },
    {
      name: "one of two zones changed",
      state: remember(emptyGateState(), [crop("guest", thumb(0)), crop("staff", thumb(0))], 0),
      crops: [crop("guest", thumb(0)), crop("staff", thumb(20))],
      now: 1_000,
      expected: { call: true, reason: "changed" as const },
    },
  ])("$name", ({ state, crops, now, expected }) => {
    expect(decide(state, crops, now, settings)).toEqual(expected);
  });

  it("remember stores thumbnails and label times per zone", () => {
    const next: GateState = remember(
      emptyGateState(),
      [crop("guest", thumb(3)), crop("staff", thumb(4))],
      99,
    );
    expect(next.zones.get("guest")).toEqual({ thumbnail: thumb(3), labeledAt: 99 });
    expect(next.zones.get("staff")).toEqual({ thumbnail: thumb(4), labeledAt: 99 });
  });
});
