import type { Zone } from "../core/zones.ts";

export type CaptionLabel = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number;
  readonly model: string;
};

const zoneTitle = (zone: Zone): string => (zone === "guest" ? "Guest" : "Staff");

const personsText = (zone: Zone, persons: number): string => {
  if (persons >= 2) {
    return "2+";
  }
  if (zone === "guest" && persons === 1) {
    return "1 person";
  }
  return String(persons);
};

const lineOf = (label: CaptionLabel): string =>
  `${zoneTitle(label.zone)} zone: ${personsText(label.zone, label.persons)} (${label.confidence.toFixed(2)}, ${label.model})`;

export const reviewCaption = (labels: ReadonlyArray<CaptionLabel>): string =>
  labels.map(lineOf).join("\n");

export const reviewedCaption = (
  labels: ReadonlyArray<{ readonly zone: Zone; readonly persons: number }>,
): string => {
  const parts = labels.map((label) => {
    const count = label.persons >= 2 ? "2+" : String(label.persons);
    return `${label.zone} ${count}`;
  });
  return `Reviewed: ${parts.join(", ")}`;
};
