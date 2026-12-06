import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { type EvaluationRating, EvaluationRatingSchema } from "../core/evaluationRating.ts";
import { utcDayKey } from "../core/utcDay.ts";

const WRITE_WARN_MS = 60_000;
const FILE_NAME = "evaluation-ratings.jsonl";

export class EvaluationRatingsWriteError extends Data.TaggedError("EvaluationRatingsWriteError")<{
  readonly reason: string;
}> {}

export class EvaluationRatingsStore extends Context.Service<
  EvaluationRatingsStore,
  {
    readonly save: (rating: EvaluationRating) => Effect.Effect<void>;
    readonly readAll: () => Effect.Effect<ReadonlyArray<EvaluationRating>>;
    readonly byFrameId: () => Effect.Effect<ReadonlyMap<string, EvaluationRating>>;
  }
>()("EvaluationRatingsStore") {}

const storeError = (error: unknown) =>
  new EvaluationRatingsWriteError({
    reason: error instanceof Error ? error.message : String(error),
  });

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const fsCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error });

const fsRead = <A>(run: () => Promise<A>, missing: A) =>
  fsCall(run).pipe(
    Effect.catchIf(isNotFound, () => Effect.succeed(missing)),
    Effect.mapError(storeError),
  );

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(EvaluationRatingSchema));

const parseLines = (text: string): ReadonlyArray<EvaluationRating> =>
  text.split("\n").flatMap((line) => Option.toArray(decodeLine(line)));

const ratingsPath = (dataDir: string, at: number) => join(dataDir, utcDayKey(at), FILE_NAME);

const newestByFrame = (
  rows: ReadonlyArray<EvaluationRating>,
): ReadonlyMap<string, EvaluationRating> => {
  const map = new Map<string, EvaluationRating>();
  for (const row of rows) {
    const prev = map.get(row.frameId);
    if (prev === undefined || row.at >= prev.at) {
      map.set(row.frameId, row);
    }
  }
  return map;
};

export const readEvaluationRatings = (
  dataDir: string,
): Effect.Effect<ReadonlyArray<EvaluationRating>, EvaluationRatingsWriteError> =>
  Effect.gen(function* () {
    const names = yield* fsRead(() => readdir(dataDir), []);
    const days = names.filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
    const rows: Array<EvaluationRating> = [];
    for (const day of days) {
      const text = yield* fsRead(() => readFile(join(dataDir, day, FILE_NAME), "utf8"), "");
      rows.push(...parseLines(text));
    }
    return rows;
  });

export const makeEvaluationRatingsStore = () =>
  Layer.effect(
    EvaluationRatingsStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";
      const lock = yield* Semaphore.make(1);
      const lastWarn = yield* Ref.make<number | undefined>(undefined);

      const logWriteError = (error: EvaluationRatingsWriteError) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const last = yield* Ref.get(lastWarn);
          if (last !== undefined && now - last < WRITE_WARN_MS) {
            return;
          }
          yield* Ref.set(lastWarn, now);
          yield* Effect.logWarning({
            event: "evaluation_ratings_write_failed",
            reason: error.reason,
          });
        });

      const save = (rating: EvaluationRating) => {
        const path = ratingsPath(dataDir, rating.at);
        return lock.withPermit(
          fsCall(async () => {
            await mkdir(dirname(path), { recursive: true });
            await appendFile(path, `${JSON.stringify(rating)}\n`, "utf8");
          }).pipe(
            Effect.mapError(storeError),
            Effect.catchTag("EvaluationRatingsWriteError", logWriteError),
          ),
        );
      };

      const readAll = () =>
        lock.withPermit(
          readEvaluationRatings(dataDir).pipe(
            Effect.catchTag("EvaluationRatingsWriteError", () => Effect.succeed([])),
          ),
        );

      const byFrameId = () => readAll().pipe(Effect.map((rows) => newestByFrame(rows)));

      return { save, readAll, byFrameId };
    }),
  );

export const EvaluationRatingsStoreLive = makeEvaluationRatingsStore();
