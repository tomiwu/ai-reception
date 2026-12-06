import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { type ReplayRunSummary, ReplayRunSummarySchema } from "../core/evaluationReplay.ts";

const FILE_NAME = "evaluation-replay-runs.jsonl";

export class EvaluationReplayWriteError extends Data.TaggedError("EvaluationReplayWriteError")<{
  readonly reason: string;
}> {}

export class EvaluationReplayStore extends Context.Service<
  EvaluationReplayStore,
  {
    readonly appendRun: (
      summary: ReplayRunSummary,
    ) => Effect.Effect<void, EvaluationReplayWriteError>;
    readonly readAll: () => Effect.Effect<ReadonlyArray<ReplayRunSummary>>;
  }
>()("EvaluationReplayStore") {}

const replayPath = (dataDir: string) => join(dataDir, FILE_NAME);

const toError = (error: unknown) =>
  new EvaluationReplayWriteError({
    reason: error instanceof Error ? error.message : String(error),
  });

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ReplayRunSummarySchema));

export const makeEvaluationReplayStore = () =>
  Layer.effect(
    EvaluationReplayStore,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const dataDir = settings.dataDir ?? "./data";

      const appendRun = (summary: ReplayRunSummary) =>
        Effect.tryPromise({
          try: async () => {
            await mkdir(dataDir, { recursive: true });
            await appendFile(replayPath(dataDir), `${JSON.stringify(summary)}\n`, "utf8");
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
              return decoded._tag === "None" ? [] : [decoded.value];
            }),
          ),
          Effect.catchTag("EvaluationReplayWriteError", () => Effect.succeed([])),
        );

      return { appendRun, readAll };
    }),
  );

export const EvaluationReplayStoreLive = makeEvaluationReplayStore();
