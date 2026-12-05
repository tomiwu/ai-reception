import type { Zone } from "./zones.ts";

export type MotionCrop = {
  readonly zone: Zone;
  readonly thumbnail: Uint8Array;
};

export type MotionGateSettings = {
  readonly motionThreshold: number;
  readonly maxLabelAgeSeconds: number;
};

export type ZoneGateEntry = {
  readonly thumbnail: Uint8Array;
  readonly labeledAt: number;
};

export type GateState = {
  readonly zones: ReadonlyMap<Zone, ZoneGateEntry>;
};

export type GateDecisionReason = "first" | "changed" | "too_old" | "unchanged" | "alert_confirm";

export type GateDecision = {
  readonly call: boolean;
  readonly reason: GateDecisionReason;
};

const zoneReason = (
  entry: ZoneGateEntry | undefined,
  crop: MotionCrop,
  now: number,
  settings: MotionGateSettings,
): GateDecisionReason => {
  if (entry === undefined) {
    return "first";
  }
  if (now - entry.labeledAt > settings.maxLabelAgeSeconds * 1_000) {
    return "too_old";
  }
  return thumbnailDifference(entry.thumbnail, crop.thumbnail) > settings.motionThreshold
    ? "changed"
    : "unchanged";
};

// When zones give different reasons, the first reason in this list wins.
const reasonPriority: ReadonlyArray<GateDecisionReason> = ["first", "too_old", "changed"];

export const thumbnailDifference = (left: Uint8Array, right: Uint8Array): number => {
  if (left.length !== right.length) {
    return Number.POSITIVE_INFINITY;
  }
  if (left.length === 0) {
    return 0;
  }
  let total = 0;
  left.forEach((value, index) => {
    total += Math.abs(value - (right[index] ?? 0));
  });
  return total / left.length;
};

export const emptyGateState = (): GateState => ({ zones: new Map() });

export const decide = (
  state: GateState,
  crops: ReadonlyArray<MotionCrop>,
  now: number,
  settings: MotionGateSettings,
): GateDecision => {
  const reasons = new Set(
    crops.map((crop) => zoneReason(state.zones.get(crop.zone), crop, now, settings)),
  );
  const reason = reasonPriority.find((candidate) => reasons.has(candidate)) ?? "unchanged";
  return { call: reason !== "unchanged", reason };
};

export const remember = (
  state: GateState,
  crops: ReadonlyArray<MotionCrop>,
  now: number,
): GateState => {
  const zones = new Map(state.zones);
  for (const crop of crops) {
    zones.set(crop.zone, { thumbnail: crop.thumbnail, labeledAt: now });
  }
  return { zones };
};
