import { randomUUID } from "node:crypto";
import { Clock, Context, Data, Effect, Layer, Result } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  decision1QuestionsForCall,
  KNOWN_DECISION1_QUESTION_LISTS,
  resolveDecision1Questions,
} from "../core/decision1Prompt.ts";
import {
  DEFAULT_DECISION1_QUESTIONS,
  type DecisionQuestion,
  decision1QuestionListVersionId,
} from "../core/decision1Questions.ts";
import type { EvaluationRecord } from "../core/evaluationRecord.ts";
import {
  type ReplayFrameOutcome,
  type ReplayRunRequest,
  type ReplayRunSummary,
  replayQuotaMessage,
} from "../core/evaluationReplay.ts";
import type { ReplayComparison } from "../core/evaluationReplayCompare.ts";
import { buildReplayComparison } from "../core/evaluationReplayCompare.ts";
import { buildEvaluationTestSet } from "../core/evaluationTestSet.ts";
import { EvaluationRatingsStore } from "./EvaluationRatingsStore.ts";
import { EvaluationReplayStore, EvaluationReplayStoreLive } from "./EvaluationReplayStore.ts";
import { findEvaluationRecord } from "./EvaluationStore.ts";
import {
  Decision1ReplayRunner,
  Decision1ReplayRunnerLive,
} from "./gemini/Decision1ReplayRunner.ts";
import {
  FlashLiteReplayRunner,
  FlashLiteReplayRunnerLive,
} from "./gemini/FlashLiteReplayRunner.ts";
import { resolveFlashLitePrompt } from "./gemini/flashLitePrompt.ts";
import { LabelStore } from "./LabelStore.ts";
import { LlmReplayBudget } from "./LlmReplayBudget.ts";

export class EvaluationReplayError extends Data.TaggedError("EvaluationReplayError")<{
  readonly reason: string;
}> {}

export class EvaluationReplay extends Context.Service<
  EvaluationReplay,
  {
    readonly run: (
      request: ReplayRunRequest,
    ) => Effect.Effect<ReplayComparison, EvaluationReplayError>;
    readonly latestComparison: () => Effect.Effect<
      ReplayComparison | undefined,
      EvaluationReplayError
    >;
  }
>()("EvaluationReplay") {}

const runIdFor = (): string => randomUUID().replaceAll("-", "").slice(0, 16);

type PreparedReplay =
  | {
      readonly evaluator: "flash_lite";
      readonly instruction: string;
      readonly promptVersionId: string;
      readonly modelId?: string;
    }
  | {
      readonly evaluator: "decision1";
      readonly questions: ReadonlyArray<DecisionQuestion>;
      readonly questionListVersionId: string;
      readonly modelId?: string;
    };

const modelOf = (input: { readonly modelId?: string | undefined }) =>
  input.modelId === undefined ? {} : { modelId: input.modelId };

const prepareReplay = (
  request: ReplayRunRequest,
  knownQuestions: ReadonlyMap<
    string,
    ReadonlyArray<DecisionQuestion>
  > = KNOWN_DECISION1_QUESTION_LISTS,
): PreparedReplay | string => {
  if (request.evaluator === "flash_lite") {
    const prompt = resolveFlashLitePrompt({
      ...(request.promptVersionId === undefined
        ? {}
        : { promptVersionId: request.promptVersionId }),
      ...(request.draftPrompt === undefined ? {} : { draftPrompt: request.draftPrompt }),
    });
    if (typeof prompt === "string") {
      return prompt;
    }
    return {
      evaluator: "flash_lite",
      instruction: prompt.instruction,
      promptVersionId: prompt.promptVersionId,
      ...modelOf(request),
    };
  }
  const resolved = resolveDecision1Questions(
    {
      ...(request.questionListVersionId === undefined
        ? {}
        : { questionListVersionId: request.questionListVersionId }),
      ...(request.draftQuestions === undefined ? {} : { draftQuestions: request.draftQuestions }),
    },
    knownQuestions,
  );
  if (typeof resolved === "string") {
    return resolved;
  }
  if (decision1QuestionsForCall(resolved.questions).length === 0) {
    return "no_enabled_questions";
  }
  return {
    evaluator: "decision1",
    questions: decision1QuestionsForCall(resolved.questions),
    questionListVersionId: resolved.questionListVersionId,
    ...modelOf(request),
  };
};

export const replayVersionLabel = (
  request: ReplayRunRequest,
  knownQuestions?: ReadonlyMap<string, ReadonlyArray<DecisionQuestion>>,
): string => {
  const prepared = prepareReplay(request, knownQuestions);
  if (typeof prepared === "string") {
    return "invalid";
  }
  return prepared.evaluator === "flash_lite"
    ? prepared.promptVersionId
    : prepared.questionListVersionId;
};

const knownQuestionLists = (
  configured: ReadonlyArray<DecisionQuestion>,
): ReadonlyMap<string, ReadonlyArray<DecisionQuestion>> => {
  const known = new Map(KNOWN_DECISION1_QUESTION_LISTS);
  known.set(decision1QuestionListVersionId(configured), configured);
  return known;
};

const withConfiguredQuestions = (
  request: ReplayRunRequest,
  configuredId: string,
): ReplayRunRequest =>
  request.evaluator === "decision1" &&
  request.draftQuestions === undefined &&
  request.questionListVersionId === undefined
    ? { ...request, questionListVersionId: configuredId }
    : request;

export const makeEvaluationReplay = () =>
  Layer.effect(
    EvaluationReplay,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const ratingsStore = yield* EvaluationRatingsStore;
      const replayStore = yield* EvaluationReplayStore;
      const labelStore = yield* LabelStore;
      const flashRunner = yield* FlashLiteReplayRunner;
      const decisionRunner = yield* Decision1ReplayRunner;
      const budget = yield* LlmReplayBudget;
      const dataDir = settings.dataDir ?? "./data";
      const configuredQuestions = settings.decision1Questions ?? DEFAULT_DECISION1_QUESTIONS;
      const knownQuestions = knownQuestionLists(configuredQuestions);
      const configuredQuestionId = decision1QuestionListVersionId(configuredQuestions);

      const loadRecords = (frameIds: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const records = new Map<string, EvaluationRecord>();
          for (const frameId of frameIds) {
            const record = yield* findEvaluationRecord(dataDir, frameId).pipe(
              Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed(undefined)),
            );
            if (record !== undefined) {
              records.set(frameId, record);
            }
          }
          return records;
        });

      const runFrame = (
        prepared: PreparedReplay,
        frameId: string,
      ): Effect.Effect<ReplayFrameOutcome> =>
        Effect.gen(function* () {
          const jpeg = yield* labelStore.readFrameJpeg(frameId);
          if (jpeg === undefined) {
            return {
              frameId,
              status: "error" as const,
              evaluator: prepared.evaluator,
              reason: "missing_frame",
            };
          }
          const now = yield* Clock.currentTimeMillis;
          const quota = yield* Effect.result(budget.tryReplayCall(prepared.evaluator, now));
          if (Result.isFailure(quota)) {
            return {
              frameId,
              status: "skipped_quota" as const,
              evaluator: prepared.evaluator,
              reason: quota.failure.reason,
            };
          }
          if (prepared.evaluator === "flash_lite") {
            return yield* flashRunner
              .evaluate({
                frameJpeg: jpeg,
                instruction: prepared.instruction,
                promptVersionId: prepared.promptVersionId,
                ...modelOf(prepared),
              })
              .pipe(
                Effect.map(
                  (result): ReplayFrameOutcome => ({
                    frameId,
                    status: "ok",
                    evaluator: "flash_lite",
                    result,
                  }),
                ),
                Effect.catch((error) =>
                  Effect.succeed({
                    frameId,
                    status: "error" as const,
                    evaluator: "flash_lite" as const,
                    reason: error.reason,
                  }),
                ),
              );
          }
          return yield* decisionRunner
            .evaluate({
              frameJpeg: jpeg,
              questions: prepared.questions,
              questionListVersionId: prepared.questionListVersionId,
              ...modelOf(prepared),
            })
            .pipe(
              Effect.map(
                (result): ReplayFrameOutcome => ({
                  frameId,
                  status: "ok",
                  evaluator: "decision1",
                  result,
                }),
              ),
              Effect.catch((error) =>
                Effect.succeed({
                  frameId,
                  status: "error" as const,
                  evaluator: "decision1" as const,
                  reason: error.reason,
                }),
              ),
            );
        });

      const comparisonFor = (
        request: ReplayRunRequest,
        outcomes: ReadonlyArray<ReplayFrameOutcome>,
        quotaStopped: string | undefined,
      ) =>
        Effect.gen(function* () {
          const ratings = yield* ratingsStore.byFrameId();
          const records = yield* loadRecords(outcomes.map((outcome) => outcome.frameId));
          return buildReplayComparison({
            evaluator: request.evaluator,
            records,
            ratings,
            replayOutcomes: outcomes,
            replayLabel: replayVersionLabel(request, knownQuestions),
            ...(quotaStopped === undefined ? {} : { quotaStopped }),
          });
        });

      const run = (request: ReplayRunRequest) =>
        Effect.gen(function* () {
          const normalized = withConfiguredQuestions(request, configuredQuestionId);
          const prepared = prepareReplay(normalized, knownQuestions);
          if (typeof prepared === "string") {
            return yield* Effect.fail(new EvaluationReplayError({ reason: prepared }));
          }
          const startedAt = yield* Clock.currentTimeMillis;
          const ratings = yield* ratingsStore.byFrameId();
          const testSet = buildEvaluationTestSet(ratings);
          const outcomes: Array<ReplayFrameOutcome> = [];
          let quotaStopped: string | undefined;
          for (const frameId of testSet.frameIds) {
            const outcome = yield* runFrame(prepared, frameId);
            if (outcome.status === "skipped_quota") {
              const message = replayQuotaMessage(outcome.reason);
              if (outcomes.length === 0) {
                return yield* Effect.fail(new EvaluationReplayError({ reason: message }));
              }
              quotaStopped = message;
              break;
            }
            outcomes.push(outcome);
          }

          const summary: ReplayRunSummary = {
            runId: runIdFor(),
            startedAt,
            finishedAt: yield* Clock.currentTimeMillis,
            request: normalized,
            outcomes,
            ...(quotaStopped === undefined ? {} : { quotaStopped }),
          };
          yield* replayStore.appendRun(summary);
          return yield* comparisonFor(normalized, outcomes, quotaStopped);
        }).pipe(
          Effect.catchTag("EvaluationReplayWriteError", (error) =>
            Effect.fail(new EvaluationReplayError({ reason: error.reason })),
          ),
        );

      const latestComparison = () =>
        replayStore.readAll().pipe(
          Effect.map((rows) => rows.at(-1)),
          Effect.flatMap((summary) =>
            summary === undefined
              ? Effect.succeed(undefined)
              : comparisonFor(summary.request, summary.outcomes, summary.quotaStopped),
          ),
          Effect.mapError(() => new EvaluationReplayError({ reason: "read_failed" })),
        );

      return { run, latestComparison };
    }),
  );

export const EvaluationReplayLive = makeEvaluationReplay().pipe(
  Layer.provide(EvaluationReplayStoreLive),
  Layer.provide(FlashLiteReplayRunnerLive),
  Layer.provide(Decision1ReplayRunnerLive),
);

export const EvaluationReplayNoop = Layer.succeed(EvaluationReplay, {
  run: () => Effect.fail(new EvaluationReplayError({ reason: "replay_disabled" })),
  latestComparison: () => Effect.succeed(undefined),
});
