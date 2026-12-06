import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { ReplayComparison } from "../core/evaluationReplayCompare.ts";
import {
  type ReplayFrameOutcome,
  ReplayRunRequestSchema,
  type ReplayRunSummary,
} from "../core/evaluationReplay.ts";

const FILE_NAME = "evaluation-replay-runs.jsonl";

const StoredReplayRunSchema = Schema.Struct({
  runId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  request: ReplayRunRequestSchema,
  outcomes: Schema.Array(Schema.Unknown),
  quotaBlocked: Schema.Boolean,
  comparison: Schema.optional(Schema.Unknown),
});

export class EvaluationReplayWriteError extends Data.TaggedError("EvaluationReplayWriteError")<{
  readonly reason: string;
}> {}

export class EvaluationReplayStore extends Context.Service<
  EvaluationReplayStore,
  {
    readonly appendRun: (
      summary: ReplayRunSummary,
      comparison?: ReplayComparison,
    ) => Effect.Effect<void, EvaluationReplayWriteError>;
    readonly readAll: () => Effect.Effect<ReadonlyArray<ReplayRunSummary>>;
    readonly latest: () => Effect.Effect<ReplayRunSummary | undefined>;
  }
>()("EvaluationReplayStore") {}

const replayPath = (dataDir: string) => join(dataDir, FILE_NAME);

const toError = (error: unknown) =>
  new EvaluationReplayWriteError({
    reason: error instanceof Error ? error.message : String(error),
  });

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(StoredReplayRunSchema));

export const makeEvaluationReplayStore = () =>
  Layer.effect(
    EvaluationReplayStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";

      const appendRun = (summary: ReplayRunSummary, comparison?: ReplayComparison) =>
        Effect.tryPromise({
          try: async () => {
            await mkdir(dataDir, { recursive: true });
            const line = JSON.stringify({
              runId: summary.runId,
              startedAt: summary.startedAt,
              finishedAt: summary.finishedAt,
              request: summary.request,
              outcomes: summary.outcomes,
              quotaBlocked: summary.quotaBlocked,
              ...(comparison === undefined ? {} : { comparison }),
            });
            await appendFile(replayPath(dataDir), `${line}\n`, "utf8");
          },
          catch: toError,
        });

      const readText = () =>
        Effect.tryPromise({
          try: () => readFile(replayPath(dataDir), "utf8"),
          catch: (error) => error,
        }).pipe(
          Effect.catchIf(isNotFound, () => Effect.succeed("")),
          Effect.mapError(toError),
        );

      const readAll = () =>
        readText().pipe(
          Effect.map((text) =>
            text.split("\n").flatMap((line) => {
              const decoded = decodeLine(line);
              if (decoded._tag === "None") {
                return [];
              }
              const row = decoded.value;
              const stored: ReplayRunSummary = {
                runId: row.runId,
                startedAt: row.startedAt,
                finishedAt: row.finishedAt,
                request: row.request,
                outcomes: row.outcomes as ReadonlyArray<ReplayFrameOutcome>,
                quotaBlocked: row.quotaBlocked,
              };
              return [stored];
            }),
          ),
          Effect.catchTag("EvaluationReplayWriteError", () => Effect.succeed([])),
        );

      const latest = () => readAll().pipe(Effect.map((rows) => rows.at(-1)));

      return { appendRun, readAll, latest };
    }),
  );

export const EvaluationReplayStoreLive = makeEvaluationReplayStore();
