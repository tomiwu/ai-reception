import { Option, Schema } from "effect";
import type { DatasetClass, ManifestRow } from "./types.ts";

const ZoneName = Schema.Literals(["guest", "staff"] as const);
const SplitName = Schema.Literals(["train", "val", "test"] as const);
const ClassName = Schema.Literals(["empty", "person"] as const);
const SourceName = Schema.Literals(["human_explicit", "human_implicit", "llm"] as const);
const OutcomeName = Schema.Literals(["useful", "missed"] as const);

const ManifestRowSchema = Schema.Struct({
  path: Schema.String,
  zone: ZoneName,
  split: SplitName,
  class: ClassName,
  persons: Schema.NumberFromString,
  labelSource: SourceName,
  llmPersons: Schema.Union([Schema.NumberFromString, Schema.Literal("")]),
  llmConfidence: Schema.Union([Schema.NumberFromString, Schema.Literal("")]),
  model: Schema.String,
  at: Schema.NumberFromString,
  frameId: Schema.String,
  alertOutcome: Schema.Union([OutcomeName, Schema.Literal("")]),
});

export const MANIFEST_HEADER =
  "path,zone,split,class,persons,labelSource,llmPersons,llmConfidence,model,at,frameId,alertOutcome";

const splitCsvLine = (line: string): ReadonlyArray<string> => {
  const parts: Array<string> = [];
  let current = "";
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index] ?? "";
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
};

const field = (columns: ReadonlyArray<string>, index: number): string | undefined => columns[index];

const toManifestRow = (columns: ReadonlyArray<string>): ManifestRow | undefined => {
  const record = {
    path: field(columns, 0) ?? "",
    zone: field(columns, 1) ?? "",
    split: field(columns, 2) ?? "",
    class: field(columns, 3) ?? "",
    persons: field(columns, 4) ?? "",
    labelSource: field(columns, 5) ?? "",
    llmPersons: field(columns, 6) ?? "",
    llmConfidence: field(columns, 7) ?? "",
    model: field(columns, 8) ?? "",
    at: field(columns, 9) ?? "",
    frameId: field(columns, 10) ?? "",
    alertOutcome: field(columns, 11) ?? "",
  };
  const decoded = Schema.decodeUnknownOption(ManifestRowSchema)(record);
  if (Option.isNone(decoded)) {
    return undefined;
  }
  return decoded.value;
};

export const parseManifestCsv = (text: string): ReadonlyArray<ManifestRow> => {
  const lines = text.split("\n").map((line) => line.trim());
  const rows: Array<ManifestRow> = [];
  for (const line of lines) {
    if (line.length === 0 || line.startsWith("path,")) {
      continue;
    }
    const parsed = toManifestRow(splitCsvLine(line));
    if (parsed !== undefined) {
      rows.push(parsed);
    }
  }
  return rows;
};

const cell = (value: string | number): string =>
  String(value).includes(",") ? `"${String(value)}"` : String(value);

export const formatManifestCsv = (rows: ReadonlyArray<ManifestRow>): string => {
  const body = rows.map((row) =>
    [
      row.path,
      row.zone,
      row.split,
      row.class,
      row.persons,
      row.labelSource,
      row.llmPersons,
      row.llmConfidence,
      row.model,
      row.at,
      row.frameId,
      row.alertOutcome,
    ]
      .map(cell)
      .join(","),
  );
  return `${MANIFEST_HEADER}\n${body.join("\n")}\n`;
};

export const predictionHeader = "path,class,confidence";

export const parsePredictionsCsv = (
  text: string,
): ReadonlyArray<{
  readonly path: string;
  readonly class: DatasetClass;
  readonly confidence: number;
}> => {
  const lines = text.split("\n").map((line) => line.trim());
  const rows: Array<{ path: string; class: DatasetClass; confidence: number }> = [];
  for (const line of lines) {
    if (line.length === 0 || line.startsWith("path,")) {
      continue;
    }
    const columns = splitCsvLine(line);
    const path = field(columns, 0);
    const className = field(columns, 1);
    const confidence = field(columns, 2);
    if (path === undefined || className === undefined || confidence === undefined) {
      continue;
    }
    if (className !== "empty" && className !== "person") {
      continue;
    }
    const value = Number(confidence);
    if (!Number.isFinite(value)) {
      continue;
    }
    rows.push({ path, class: className, confidence: value });
  }
  return rows;
};
