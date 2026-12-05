import type { GateDecisionReason } from "./motionGate.ts";
import {
  boxOverlapsZone,
  type NamedZoneShape,
  pointInZone,
  type PixelBox,
  type ZoneShape,
} from "./zones.ts";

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
  readonly motionGateEnabled: boolean;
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

// A seated receptionist often gets a low score or a box that is only partly in the staff zone.
// Thus the staff zone has its own threshold, and a box counts when it overlaps the zone.
export const staffPersonsInZone = (
  boxes: ReadonlyArray<PersonBox>,
  shape: ZoneShape,
  staffMinConfidence: number,
): number =>
  boxes.filter((box) => box.confidence >= staffMinConfidence && boxOverlapsZone(shape, box)).length;

export const zonePersons = (
  { zone, shape }: NamedZoneShape,
  boxes: ReadonlyArray<PersonBox>,
  minConfidence: number,
  staffMinConfidence: number,
): number =>
  zone === "staff"
    ? staffPersonsInZone(boxes, shape, staffMinConfidence)
    : personsInZone(boxes, shape, minConfidence);

// The detector must keep boxes down to the lower threshold. Else the staff threshold has no effect.
// zonePersons then applies the threshold of each zone.
export const detectorMinConfidence = (minConfidence: number, staffMinConfidence: number): number =>
  Math.min(minConfidence, staffMinConfidence);

export const trimLlmCallTimes = (
  llmCallTimes: ReadonlyArray<number>,
  now: number,
): ReadonlyArray<number> => llmCallTimes.filter((at) => now - at < DAY_MS);

// Guest>=1 and staff=0 on the detector boxes.
export const isAlertCandidate = (
  zones: ReadonlyArray<NamedZoneShape>,
  boxes: ReadonlyArray<PersonBox>,
  minConfidence: number,
  staffMinConfidence: number,
): boolean => {
  const persons = (zone: NamedZoneShape["zone"]) =>
    zones
      .filter((named) => named.zone === zone)
      .reduce(
        (sum, named) => sum + zonePersons(named, boxes, minConfidence, staffMinConfidence),
        0,
      );
  return persons("guest") >= 1 && persons("staff") < 1;
};

// Map normalised boxes from a crop back to the full frame.
export const cropBoxesToFrame = (
  boxes: ReadonlyArray<PersonBox>,
  crop: PixelBox,
  frameWidth: number,
  frameHeight: number,
): ReadonlyArray<PersonBox> => {
  const scaleX = crop.width / frameWidth;
  const scaleY = crop.height / frameHeight;
  const offsetX = crop.left / frameWidth;
  const offsetY = crop.top / frameHeight;
  return boxes.map((box) => ({
    x: offsetX + box.x * scaleX,
    y: offsetY + box.y * scaleY,
    w: box.w * scaleX,
    h: box.h * scaleY,
    confidence: box.confidence,
  }));
};

export const decidePersonFilter = (input: PersonFilterInput): PersonFilterResult => {
  if (isAlertCandidate(input.zones, input.boxes, input.minConfidence, input.staffMinConfidence)) {
    return result("call_llm");
  }
  if (input.motionGateEnabled && input.motionReason === "unchanged") {
    return result("reuse");
  }
  if (trimLlmCallTimes(input.llmCallTimes, input.now).length >= input.maxCallsPerDay) {
    return result("skip_empty");
  }
  const sampleDue =
    input.lastRealLlmAt === undefined || input.now - input.lastRealLlmAt >= input.sampleIntervalMs;
  return sampleDue ? result("call_llm", true) : result("skip_empty");
};
