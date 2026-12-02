import type { CountDatasetClass, DatasetClass, ExportClassScheme, ManifestClass } from "./types.ts";

export const personsToClass = (persons: number): DatasetClass =>
  persons >= 1 ? "person" : "empty";

export const personsToCountClass = (persons: number): CountDatasetClass => {
  if (persons <= 0) {
    return "0";
  }
  if (persons === 1) {
    return "1";
  }
  return "2+";
};

export const classForPersons = (persons: number, scheme: ExportClassScheme): ManifestClass =>
  scheme === "count" ? personsToCountClass(persons) : personsToClass(persons);
