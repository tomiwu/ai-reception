import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { type EvaluationRecord, EvaluationRecordSchema } from "../core/evaluationRecord.ts";
import { utcDayKey } from "../core/utcDay.ts";

const WRITE_WARN_MS = 60_000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1_000;
const DAY_MS = 86_400_000;
const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/;
const FILE_NAME = "evaluation.jsonl";

export class EvaluationStoreWriteError extends Data.TaggedError("EvaluationStoreWriteError")<{
  readonly reason: string;
}> {}

export class EvaluationStore extends Context.Service<
  EvaluationStore,
  {
    readonly append: (record: EvaluationRecord) => Effect.Effect<void>;
    // Removes rows older than the max age. Then keeps only the newest max rows over all days.
    readonly runRetention: () => Effect.Effect<void>;
  }
>()("EvaluationStore") {}

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(EvaluationRecordSchema));

const storeError = (error: unknown) =>
  new EvaluationStoreWriteError({ reason: error instanceof Error ? error.message : String(error) });

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const fsCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error });

// A missing file or folder gives the fallback value.
const fsRead = <A>(run: () => Promise<A>, missing: A) =>
  fsCall(run).pipe(
    Effect.catchIf(isNotFound, () => Effect.succeed(missing)),
    Effect.mapError(storeError),
  );

const parseLines = (text: string): ReadonlyArray<EvaluationRecord> =>
  text.split("\n").flatMap((line) => Option.toArray(decodeLine(line)));

const toLines = (rows: ReadonlyArray<EvaluationRecord>): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const makeEvaluationStore = () =>
  Layer.effect(
    EvaluationStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";
      const maxAgeMs = (settings.evaluationStoreDays ?? 30) * DAY_MS;
      const maxRows = settings.evaluationStoreMaxRows ?? Number.POSITIVE_INFINITY;
      // Appends and retention rewrites use one lock, so no row is lost.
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

      const pruneDay = (path: string, now: number, budget: number) =>
        Effect.gen(function* () {
          const rows = parseLines(yield* fsRead(() => readFile(path, "utf8"), ""));
          const fresh = rows.filter((row) => now - row.at <= maxAgeMs);
          const kept = fresh.slice(Math.max(0, fresh.length - budget));
          if (kept.length !== rows.length) {
            yield* fsCall(() =>
              kept.length === 0
                ? rm(path, { force: true })
                : writeFile(path, toLines(kept), "utf8"),
            ).pipe(Effect.mapError(storeError));
          }
          return kept.length;
        });

      const retain = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const names = yield* fsRead(() => readdir(dataDir), []);
        // Newest day first, so the row budget keeps the newest rows.
        const days = names
          .filter((name) => DAY_NAME.test(name))
          .sort()
          .reverse();
        let budget = maxRows;
        for (const day of days) {
          budget -= yield* pruneDay(join(dataDir, day, FILE_NAME), now, budget);
        }
      });

      const runRetention = () =>
        lock.withPermit(
          retain.pipe(
            Effect.catchTag("EvaluationStoreWriteError", (error) =>
              Effect.logWarning({
                event: "evaluation_store_retention_failed",
                reason: error.reason,
              }),
            ),
          ),
        );

      const append = (record: EvaluationRecord) => {
        const path = join(dataDir, utcDayKey(record.at), FILE_NAME);
        return lock.withPermit(
          fsCall(async () => {
            await mkdir(dirname(path), { recursive: true });
            await appendFile(path, toLines([record]), "utf8");
          }).pipe(
            Effect.mapError(storeError),
            Effect.catchTag("EvaluationStoreWriteError", logWriteError),
          ),
        );
      };

      return { append, runRetention };
    }),
  );

export const EvaluationStoreLive = makeEvaluationStore();

const evaluationPath = (dataDir: string, day: string) => join(dataDir, day, FILE_NAME);

export const findEvaluationRecord = (
  dataDir: string,
  frameId: string,
): Effect.Effect<EvaluationRecord | undefined, EvaluationStoreWriteError> => {
  const at = Number(frameId);
  if (!Number.isFinite(at)) {
    return Effect.succeed(undefined);
  }
  const day = utcDayKey(at);
  return readEvaluationRecords(dataDir, day, day).pipe(
    Effect.map((rows) => rows.find((row) => row.frameId === frameId)),
  );
};

export const readEvaluationRecords = (
  dataDir: string,
  fromDay?: string,
  toDay?: string,
): Effect.Effect<ReadonlyArray<EvaluationRecord>, EvaluationStoreWriteError> =>
  Effect.gen(function* () {
    const names = yield* fsRead(() => readdir(dataDir), []);
    const days = names
      .filter((name) => DAY_NAME.test(name))
      .filter((day) => {
        if (fromDay !== undefined && day < fromDay) {
          return false;
        }
        if (toDay !== undefined && day > toDay) {
          return false;
        }
        return true;
      })
      .sort();
    const rows: Array<EvaluationRecord> = [];
    for (const day of days) {
      const text = yield* fsRead(() => readFile(evaluationPath(dataDir, day), "utf8"), "");
      rows.push(...parseLines(text));
    }
    return rows;
  });

export const evaluationStoreRetention = Effect.gen(function* () {
  const store = yield* EvaluationStore;
  yield* store.runRetention();
}).pipe(Effect.repeat(Schedule.spaced(RETENTION_INTERVAL_MS)));
