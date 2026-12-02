import type { Zone } from "../core/zones.ts";

export type CaptionLabel = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number;
  readonly model: string;
};

export const zoneTitle = (zone: Zone): string => (zone === "guest" ? "Guest" : "Staff");

export const countText = (persons: number): string => (persons >= 2 ? "2+" : String(persons));

const personsText = (zone: Zone, persons: number): string =>
  zone === "guest" && persons === 1 ? "1 person" : countText(persons);

// For example "Guest zone: 1 person (0.62, gemini-flash-lite-latest)".
export const reviewCaption = (labels: ReadonlyArray<CaptionLabel>): string =>
  labels
    .map(
      (label) =>
        `${zoneTitle(label.zone)} zone: ${personsText(label.zone, label.persons)} (${label.confidence.toFixed(2)}, ${label.model})`,
    )
    .join("\n");

// For example "Reviewed: guest 0, staff 1".
export const reviewedCaption = (
  labels: ReadonlyArray<{ readonly zone: Zone; readonly persons: number }>,
): string =>
  `Reviewed: ${labels.map((label) => `${label.zone} ${countText(label.persons)}`).join(", ")}`;
