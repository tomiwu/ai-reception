import type { DatasetClass } from "./types.ts";

export const personsToClass = (persons: number): DatasetClass =>
  persons >= 1 ? "person" : "empty";
