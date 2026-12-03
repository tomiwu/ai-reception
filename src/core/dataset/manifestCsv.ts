import { Option, Schema } from "effect";
import type { ManifestRow, PredictionRow } from "./types.ts";

const CsvNumber = Schema.NonEmptyString.pipe(Schema.decodeTo(Schema.FiniteFromString));
const CsvOptionalNumber = Schema.Union([Schema.Literal(""), CsvNumber]);
const ManifestClassName = Schema.Literals(["empty", "person", "0", "1", "2+"] as const);
const PredictionClassName = Schema.Literals(["empty", "person"] as const);

const ManifestRowSchema = Schema.Struct({
  path: Schema.String,
  zone: Schema.Literals(["guest", "staff"] as const),
  split: Schema.Literals(["train", "val", "test"] as const),
  class: ManifestClassName,
  persons: CsvNumber,
  labelSource: Schema.Literals(["human_explicit", "human_implicit", "llm"] as const),
  llmPersons: CsvOptionalNumber,
  llmConfidence: CsvOptionalNumber,
  model: Schema.String,
  at: CsvNumber,
  frameId: Schema.String,
  alertOutcome: Schema.Literals(["useful", "missed", ""] as const),
  staffArrivalSeconds: CsvOptionalNumber,
  outcomeWeight: CsvOptionalNumber,
  falseAlarm: Schema.Literals(["yes", ""] as const),
  sampleWeight: CsvOptionalNumber,
});

const PredictionRowSchema = Schema.Struct({
  path: Schema.String,
  class: PredictionClassName,
  confidence: CsvNumber,
});

const MANIFEST_COLUMNS = [
  "path",
  "zone",
  "split",
  "class",
  "persons",
  "labelSource",
  "llmPersons",
  "llmConfidence",
  "model",
  "at",
  "frameId",
  "alertOutcome",
  "staffArrivalSeconds",
  "outcomeWeight",
  "falseAlarm",
  "sampleWeight",
] as const;

const PREDICTION_COLUMNS = ["path", "class", "confidence"] as const;

export const MANIFEST_HEADER = MANIFEST_COLUMNS.join(",");

// RFC 4180 fields on one line: a quoted field can hold a comma and a doubled quote.
const splitCsvLine = (line: string): ReadonlyArray<string> => {
  const fields: Array<string> = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line.charAt(index);
    if (quoted && ch === '"') {
      if (line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = false;
      }
    } else if (!quoted && ch === '"') {
      quoted = true;
    } else if (!quoted && ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
};

const csvCell = (value: string | number): string => {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

// Rows of a CSV file with a header line. Rows that do not decode are skipped.
const parseCsv = <A>(
  text: string,
  columns: ReadonlyArray<string>,
  decode: (record: unknown) => Option.Option<A>,
): ReadonlyArray<A> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("path,"))
    .flatMap((line) => {
      const fields = splitCsvLine(line);
      const record = Object.fromEntries(columns.map((name, index) => [name, fields[index] ?? ""]));
      return Option.toArray(decode(record));
    });

export const parseManifestCsv = (text: string): ReadonlyArray<ManifestRow> =>
  parseCsv(text, MANIFEST_COLUMNS, Schema.decodeUnknownOption(ManifestRowSchema));

export const parsePredictionsCsv = (text: string): ReadonlyArray<PredictionRow> =>
  parseCsv(text, PREDICTION_COLUMNS, Schema.decodeUnknownOption(PredictionRowSchema));

export const formatManifestCsv = (rows: ReadonlyArray<ManifestRow>): string => {
  const body = rows.map((row) => MANIFEST_COLUMNS.map((name) => csvCell(row[name])).join(","));
  return `${[MANIFEST_HEADER, ...body].join("\n")}\n`;
};
