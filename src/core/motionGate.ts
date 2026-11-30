import type { Zone } from "./zones.js";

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

export type GateDecisionReason = "first" | "changed" | "too_old" | "unchanged";

export type GateDecision = {
  readonly call: boolean;
  readonly reason: GateDecisionReason;
};

const reasonRank: Record<Exclude<GateDecisionReason, "unchanged">, number> = {
  first: 3,
  too_old: 2,
  changed: 1,
};

const maxAgeMs = (settings: MotionGateSettings): number => settings.maxLabelAgeSeconds * 1_000;

export const thumbnailDifference = (left: Uint8Array, right: Uint8Array): number => {
  if (left.length !== right.length) {
    return Number.POSITIVE_INFINITY;
  }
  if (left.length === 0) {
    return 0;
  }
  let total = 0;
  for (let index = 0; index < left.length; index++) {
    const leftValue = left[index];
    const rightValue = right[index];
    if (leftValue === undefined || rightValue === undefined) {
      return Number.POSITIVE_INFINITY;
    }
    total += Math.abs(leftValue - rightValue);
  }
  return total / left.length;
};

export const emptyGateState = (): GateState => ({ zones: new Map() });

const pickReason = (
  current: GateDecisionReason,
  next: Exclude<GateDecisionReason, "unchanged">,
): GateDecisionReason => {
  if (current === "unchanged") {
    return next;
  }
  return reasonRank[next] >= reasonRank[current] ? next : current;
};

export const decide = (
  state: GateState,
  crops: ReadonlyArray<MotionCrop>,
  now: number,
  settings: MotionGateSettings,
): GateDecision => {
  let call = false;
  let reason: GateDecisionReason = "unchanged";
  const staleAfter = maxAgeMs(settings);

  for (const crop of crops) {
    const entry = state.zones.get(crop.zone);
    if (entry === undefined) {
      call = true;
      reason = pickReason(reason, "first");
      continue;
    }
    if (now - entry.labeledAt > staleAfter) {
      call = true;
      reason = pickReason(reason, "too_old");
      continue;
    }
    const difference = thumbnailDifference(entry.thumbnail, crop.thumbnail);
    if (difference > settings.motionThreshold) {
      call = true;
      reason = pickReason(reason, "changed");
    }
  }

  if (!call) {
    return { call: false, reason: "unchanged" };
  }
  return { call: true, reason };
};

export const remember = (
  state: GateState,
  crops: ReadonlyArray<MotionCrop>,
  now: number,
): GateState => {
  const zones = new Map(state.zones);
  for (const crop of crops) {
    zones.set(crop.zone, {
      thumbnail: crop.thumbnail,
      labeledAt: now,
    });
  }
  return { zones };
};
