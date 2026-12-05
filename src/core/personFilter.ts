import type { GateDecisionReason } from "./motionGate.ts";
import { boxOverlapsZone, type NamedZoneShape, pointInZone, type ZoneShape } from "./zones.ts";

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
  readonly staffMinConfidence: number;
  readonly lastRealLlmAt: number | undefined;
  readonly llmCallTimes: ReadonlyArray<number>;
  readonly now: number;
  readonly sampleIntervalMs: number;
  readonly maxCallsPerDay: number;
};

const DAY_MS = 86_400_000;

const result = (decision: PersonFilterDecision, periodicSample = false): PersonFilterResult => ({
  decision,
  periodicSample,
});

// A box is in a zone when its centre is in the zone.
export const personsInZone = (
  boxes: ReadonlyArray<PersonBox>,
  shape: ZoneShape,
  minConfidence: number,
): number =>
  boxes.filter(
    (box) =>
      box.confidence >= minConfidence && pointInZone(shape, box.x + box.w / 2, box.y + box.h / 2),
  ).length;

// The staff zone uses overlap and a separate confidence threshold.
export const staffPersonsInZone = (
  boxes: ReadonlyArray<PersonBox>,
  shape: ZoneShape,
  staffMinConfidence: number,
): number =>
  boxes.filter((box) => box.confidence >= staffMinConfidence && boxOverlapsZone(shape, box)).length;

export const staffBoxPresent = (
  boxes: ReadonlyArray<PersonBox>,
  staffShape: ZoneShape | undefined,
  staffMinConfidence: number,
): boolean =>
  staffShape === undefined ? false : staffPersonsInZone(boxes, staffShape, staffMinConfidence) > 0;

const zoneHasPerson = (
  zone: NamedZoneShape,
  boxes: ReadonlyArray<PersonBox>,
  minConfidence: number,
  staffMinConfidence: number,
): boolean =>
  zone.zone === "staff"
    ? staffPersonsInZone(boxes, zone.shape, staffMinConfidence) > 0
    : personsInZone(boxes, zone.shape, minConfidence) > 0;

export const trimLlmCallTimes = (
  llmCallTimes: ReadonlyArray<number>,
  now: number,
): ReadonlyArray<number> => llmCallTimes.filter((at) => now - at < DAY_MS);

export const decidePersonFilter = (input: PersonFilterInput): PersonFilterResult => {
  if (input.motionReason === "unchanged") {
    return result("reuse");
  }
  const occupied = input.zones
    .filter((zone) =>
      zoneHasPerson(zone, input.boxes, input.minConfidence, input.staffMinConfidence),
    )
    .map((zone) => zone.zone);
  // The wait alert needs guest labels, so the daily cap does not stop a guest-zone call.
  if (occupied.includes("guest")) {
    return result("call_llm");
  }
  if (trimLlmCallTimes(input.llmCallTimes, input.now).length >= input.maxCallsPerDay) {
    return result("skip_empty");
  }
  if (occupied.length > 0) {
    return result("call_llm");
  }
  const sampleDue =
    input.lastRealLlmAt === undefined || input.now - input.lastRealLlmAt >= input.sampleIntervalMs;
  return sampleDue ? result("call_llm", true) : result("skip_empty");
};
