import type { GateDecisionReason } from "./motionGate.ts";
import { type NamedZoneShape, pointInZone } from "./zones.ts";

export type PersonBox = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly confidence: number;
};

export type PersonFilterDecision = "call_llm" | "reuse" | "skip_empty";

export type PersonFilterResult = {
  readonly decision: PersonFilterDecision;
  readonly periodicSample: boolean;
};

export type PersonFilterInput = {
  readonly motionReason: GateDecisionReason;
  readonly boxes: ReadonlyArray<PersonBox>;
  readonly zones: ReadonlyArray<NamedZoneShape>;
  readonly minConfidence: number;
  readonly lastRealLlmAt: number | undefined;
  readonly llmCallTimes: ReadonlyArray<number>;
  readonly now: number;
  readonly sampleIntervalMs: number;
  readonly maxCallsPerDay: number;
};

const DAY_MS = 86_400_000;

const centre = (box: PersonBox): { readonly x: number; readonly y: number } => ({
  x: box.x + box.w / 2,
  y: box.y + box.h / 2,
});

const boxInZone = (
  box: PersonBox,
  shape: NamedZoneShape["shape"],
  minConfidence: number,
): boolean => box.confidence >= minConfidence && pointInZone(shape, centre(box).x, centre(box).y);

type ZonePresence = {
  readonly guest: boolean;
  readonly staff: boolean;
};

const presenceInZones = (
  boxes: ReadonlyArray<PersonBox>,
  zones: ReadonlyArray<NamedZoneShape>,
  minConfidence: number,
): ZonePresence => {
  let guest = false;
  let staff = false;
  for (const box of boxes) {
    for (const zone of zones) {
      if (!boxInZone(box, zone.shape, minConfidence)) {
        continue;
      }
      if (zone.zone === "guest") {
        guest = true;
      } else {
        staff = true;
      }
    }
  }
  return { guest, staff };
};

const callsInLastDay = (llmCallTimes: ReadonlyArray<number>, now: number): number =>
  llmCallTimes.filter((at) => now - at < DAY_MS).length;

const sampleDue = (
  lastRealLlmAt: number | undefined,
  now: number,
  sampleIntervalMs: number,
): boolean => (lastRealLlmAt === undefined ? true : now - lastRealLlmAt >= sampleIntervalMs);

export const decidePersonFilter = (input: PersonFilterInput): PersonFilterResult => {
  if (input.motionReason === "unchanged") {
    return { decision: "reuse", periodicSample: false };
  }

  const atCap = callsInLastDay(input.llmCallTimes, input.now) >= input.maxCallsPerDay;
  const presence = presenceInZones(input.boxes, input.zones, input.minConfidence);
  const periodicSample = sampleDue(input.lastRealLlmAt, input.now, input.sampleIntervalMs);

  if (presence.guest) {
    return { decision: "call_llm", periodicSample: false };
  }
  if (presence.staff) {
    if (atCap) {
      return { decision: "skip_empty", periodicSample: false };
    }
    return { decision: "call_llm", periodicSample: false };
  }
  if (periodicSample && !atCap) {
    return { decision: "call_llm", periodicSample: true };
  }
  return { decision: "skip_empty", periodicSample: false };
};

export const trimLlmCallTimes = (
  llmCallTimes: ReadonlyArray<number>,
  now: number,
): ReadonlyArray<number> => llmCallTimes.filter((at) => now - at < DAY_MS);
