import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  Clock,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { EvaluationRecordSchema, type EvaluationRecord } from "../core/evaluationRecord.ts";
import { utcDayKey } from "../core/utcDay.ts";

const WRITE_WARN_MS = 60_000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1_000;
const DAY_MS = 86_400_000;
const DAY_NAME = /^(\d{4})-(\d{2})-(\d{2})$/;

export class EvaluationStoreWriteError extends Data.TaggedError("EvaluationStoreWriteError")<{
  readonly reason: string;
}> {}

export class EvaluationStore extends Context.Service<
  EvaluationStore,
  {
    readonly append: (record: EvaluationRecord) => Effect.Effect<void>;
    readonly runRetention: () => Effect.Effect<void, EvaluationStoreWriteError>;
  }
>()("EvaluationStore") {}

const evaluationPath = (dataDir: string, at: number) =>
  join(dataDir, utcDayKey(at), "evaluation.jsonl");

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(EvaluationRecordSchema));

const withinDays = (at: number, now: number, days: number): boolean => now - at <= days * DAY_MS;

const isDayName = (name: string): boolean => DAY_NAME.test(name);

const readRows = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return undefined;
        }
        throw error;
      }
    },
    catch: (error) =>
      new EvaluationStoreWriteError({
        reason: error instanceof Error ? error.message : "read_failed",
      }),
  });

const writeFileLines = async (path: string, rows: ReadonlyArray<EvaluationRecord>) => {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
};

const parseLines = (text: string | undefined): ReadonlyArray<EvaluationRecord> => {
  if (text === undefined) {
    return [];
  }
  const rows: Array<EvaluationRecord> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const decoded = decodeLine(trimmed);
    if (Option.isSome(decoded)) {
      rows.push(decoded.value);
    }
  }
  return rows;
};

export const makeEvaluationStore = () =>
  Layer.effect(
    EvaluationStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";
      const storeOn = (settings.evaluationStore ?? "on") === "on";
      const storeDays = settings.evaluationStoreDays ?? 30;
      const maxRows = settings.evaluationStoreMaxRows;
      const lock = yield* Semaphore.make(1);
      const lastWarn = yield* Ref.make<number | undefined>(undefined);

      const logWriteError = (error: EvaluationStoreWriteError) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const last = yield* Ref.get(lastWarn);
          if (last !== undefined && now - last < WRITE_WARN_MS) {
            return;
          }
          yield* Ref.set(lastWarn, now);
          yield* Effect.logWarning({
            event: "evaluation_store_write_failed",
            reason: error.reason,
          });
        });

      const pruneFile = (path: string, now: number) =>
        Effect.gen(function* () {
          const text = yield* readRows(path);
          const rows = parseLines(text);
          let kept = rows.filter((row) => withinDays(row.at, now, storeDays));
          if (maxRows !== undefined && kept.length > maxRows) {
            kept = kept.slice(kept.length - maxRows);
          }
          if (kept.length === rows.length) {
            return;
          }
          if (kept.length === 0) {
            yield* Effect.tryPromise({
              try: () => rm(path, { force: true }),
              catch: () => new EvaluationStoreWriteError({ reason: "remove_failed" }),
            }).pipe(Effect.catchTag("EvaluationStoreWriteError", () => Effect.void));
            return;
          }
          yield* Effect.tryPromise({
            try: () => writeFileLines(path, kept),
            catch: (error) =>
              new EvaluationStoreWriteError({
                reason: error instanceof Error ? error.message : "write_failed",
              }),
          }).pipe(Effect.catchTag("EvaluationStoreWriteError", () => Effect.void));
        });

      const runRetention = () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const names = yield* Effect.tryPromise({
            try: async () => {
              try {
                return await readdir(dataDir);
              } catch (error) {
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "code" in error &&
                  error.code === "ENOENT"
                ) {
                  return [];
                }
                throw error;
              }
            },
            catch: (error) =>
              new EvaluationStoreWriteError({
                reason: error instanceof Error ? error.message : "list_failed",
              }),
          }).pipe(Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed([])));

          for (const day of names) {
            if (!isDayName(day)) {
              continue;
            }
            const folder = join(dataDir, day);
            const path = join(folder, "evaluation.jsonl");
            const text = yield* readRows(path);
            const rows = parseLines(text);
            if (rows.length === 0) {
              continue;
            }
            const youngest = Math.max(...rows.map((row) => row.at));
            if (!withinDays(youngest, now, storeDays)) {
              yield* Effect.tryPromise({
                try: () => rm(path, { force: true }),
                catch: () => new EvaluationStoreWriteError({ reason: "remove_failed" }),
              }).pipe(Effect.catchTag("EvaluationStoreWriteError", () => Effect.void));
              continue;
            }
            yield* pruneFile(path, now);
          }
        });

      const append = (record: EvaluationRecord) => {
        if (!storeOn) {
          return Effect.void;
        }
        const path = evaluationPath(dataDir, record.at);
        return lock.withPermit(
          Effect.tryPromise({
            try: async () => {
              await mkdir(dirname(path), { recursive: true });
              await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
            },
            catch: (error) =>
              new EvaluationStoreWriteError({
                reason: error instanceof Error ? error.message : "append_failed",
              }),
          }).pipe(Effect.catchTag("EvaluationStoreWriteError", logWriteError)),
        );
      };

      return { append, runRetention };
    }),
  );

export const EvaluationStoreLive = makeEvaluationStore();

export const evaluationStoreRetention = Effect.gen(function* () {
  const store = yield* EvaluationStore;
  yield* store.runRetention().pipe(Effect.catchTag("EvaluationStoreWriteError", () => Effect.void));
}).pipe(Effect.repeat(Schedule.spaced(RETENTION_INTERVAL_MS)));
