import { createHash, randomUUID } from "node:crypto";
import { Clock, Context, Data, Effect, Layer, Result } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { decision1QuestionsForCall, resolveDecision1Questions } from "../core/decision1Prompt.ts";
import { buildEvaluationTestSet } from "../core/evaluationTestSet.ts";
import type { ReplayComparison } from "../core/evaluationReplayCompare.ts";
import { buildReplayComparison } from "../core/evaluationReplayCompare.ts";
import type {
  ReplayFrameOutcome,
  ReplayRunRequest,
  ReplayRunSummary,
} from "../core/evaluationReplay.ts";
import type { EvaluationRecord } from "../core/evaluationRecord.ts";
import { EvaluationRatingsStore } from "./EvaluationRatingsStore.ts";
import { findEvaluationRecord } from "./EvaluationStore.ts";
import { EvaluationReplayStore, EvaluationReplayStoreLive } from "./EvaluationReplayStore.ts";
import { LabelStore } from "./LabelStore.ts";
import {
  LlmReplayBudget,
  LlmReplayBudgetLive,
  type LlmReplayBudgetKind,
} from "./LlmReplayBudget.ts";
import { resolveFlashLitePrompt } from "./gemini/flashLitePrompt.ts";
import {
  Decision1ReplayRunner,
  Decision1ReplayRunnerLive,
} from "./gemini/Decision1ReplayRunner.ts";
import {
  FlashLiteReplayRunner,
  FlashLiteReplayRunnerLive,
} from "./gemini/FlashLiteReplayRunner.ts";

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

const runIdFor = (startedAt: number): string =>
  createHash("sha256").update(`${startedAt}:${randomUUID()}`).digest("hex").slice(0, 16);

const flashPromptArgs = (
  request: ReplayRunRequest,
): Parameters<typeof resolveFlashLitePrompt>[0] => ({
  ...(request.promptVersionId === undefined ? {} : { promptVersionId: request.promptVersionId }),
  ...(request.draftPrompt === undefined ? {} : { draftPrompt: request.draftPrompt }),
});

const decisionArgs = (
  request: ReplayRunRequest,
): Parameters<typeof resolveDecision1Questions>[0] => ({
  ...(request.questionListVersionId === undefined
    ? {}
    : { questionListVersionId: request.questionListVersionId }),
  ...(request.draftQuestions === undefined ? {} : { draftQuestions: request.draftQuestions }),
});

const validateRequest = (request: ReplayRunRequest): string | undefined => {
  if (request.evaluator === "flash_lite") {
    const prompt = resolveFlashLitePrompt(flashPromptArgs(request));
    return typeof prompt === "string" ? prompt : undefined;
  }
  const questions = resolveDecision1Questions(decisionArgs(request));
  return typeof questions === "string" ? questions : undefined;
};

export const replayVersionLabel = (request: ReplayRunRequest): string => {
  if (request.evaluator === "flash_lite") {
    const prompt = resolveFlashLitePrompt(flashPromptArgs(request));
    return typeof prompt === "string" ? "invalid" : prompt.promptVersionId;
  }
  const resolved = resolveDecision1Questions(decisionArgs(request));
  return typeof resolved === "string" ? "invalid" : resolved.questionListVersionId;
};

export const budgetKindFor = (request: ReplayRunRequest): LlmReplayBudgetKind =>
  request.evaluator === "flash_lite" ? "flash_lite" : "decision1";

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

      const runFrame = (
        request: ReplayRunRequest,
        frameId: string,
      ): Effect.Effect<ReplayFrameOutcome> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const quota = yield* Effect.result(budget.tryReplayCall(request.evaluator, now));
          if (Result.isFailure(quota) && quota.failure._tag === "ReplayQuotaError") {
            return {
              frameId,
              status: "skipped_quota",
              evaluator: request.evaluator,
              reason: quota.failure.reason,
            } as const;
          }
          const jpeg = yield* labelStore.readFrameJpeg(frameId);
          if (jpeg === undefined) {
            return {
              frameId,
              status: "error",
              evaluator: request.evaluator,
              reason: "missing_frame",
            } as const;
          }
          if (request.evaluator === "flash_lite") {
            const prompt = resolveFlashLitePrompt(flashPromptArgs(request));
            if (typeof prompt === "string") {
              return {
                frameId,
                status: "error",
                evaluator: "flash_lite",
                reason: prompt,
              } as const;
            }
            const evaluateInput = {
              frameJpeg: jpeg,
              instruction: prompt.instruction,
              promptVersionId: prompt.promptVersionId,
              ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
            };
            return yield* flashRunner.evaluate(evaluateInput).pipe(
              Effect.map(
                (value): ReplayFrameOutcome => ({
                  frameId,
                  status: "ok",
                  evaluator: "flash_lite",
                  result: value,
                }),
              ),
              Effect.catch((error) =>
                Effect.succeed({
                  frameId,
                  status: "error",
                  evaluator: "flash_lite",
                  reason: error.reason,
                } as const),
              ),
            );
          }
          const resolved = resolveDecision1Questions(decisionArgs(request));
          if (typeof resolved === "string") {
            return {
              frameId,
              status: "error",
              evaluator: "decision1",
              reason: resolved,
            } as const;
          }
          const evaluateInput = {
            frameJpeg: jpeg,
            questions: decision1QuestionsForCall(resolved.questions),
            questionListVersionId: resolved.questionListVersionId,
            ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
          };
          return yield* decisionRunner.evaluate(evaluateInput).pipe(
            Effect.map(
              (value): ReplayFrameOutcome => ({
                frameId,
                status: "ok",
                evaluator: "decision1",
                result: value,
              }),
            ),
            Effect.catch((error) =>
              Effect.succeed({
                frameId,
                status: "error",
                evaluator: "decision1",
                reason: error.reason,
              } as const),
            ),
          );
        });

      const run = (request: ReplayRunRequest) =>
        Effect.gen(function* () {
          const problem = validateRequest(request);
          if (problem !== undefined) {
            return yield* Effect.fail(new EvaluationReplayError({ reason: problem }));
          }
          const startedAt = yield* Clock.currentTimeMillis;
          const ratings = yield* ratingsStore.byFrameId();
          const testSet = buildEvaluationTestSet(ratings);
          const records = new Map<string, EvaluationRecord>();
          for (const frameId of testSet.frameIds) {
            const record = yield* findEvaluationRecord(dataDir, frameId).pipe(
              Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed(undefined)),
            );
            if (record !== undefined) {
              records.set(frameId, record);
            }
          }

          const outcomes: Array<ReplayFrameOutcome> = [];
          let quotaBlocked = false;
          for (const frameId of testSet.frameIds) {
            const outcome = yield* runFrame(request, frameId);
            outcomes.push(outcome);
            if (outcome.status === "skipped_quota") {
              quotaBlocked = true;
              break;
            }
          }

          const finishedAt = yield* Clock.currentTimeMillis;
          const summary: ReplayRunSummary = {
            runId: runIdFor(startedAt),
            startedAt,
            finishedAt,
            request,
            outcomes,
            quotaBlocked,
          };
          const comparison = buildReplayComparison({
            evaluator: request.evaluator,
            records,
            ratings,
            replayOutcomes: outcomes,
            replayLabel: replayVersionLabel(request),
          });
          yield* replayStore.appendRun(summary, comparison);
          return comparison;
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
              : Effect.gen(function* () {
                  const ratings = yield* ratingsStore.byFrameId();
                  const records = new Map<string, EvaluationRecord>();
                  for (const outcome of summary.outcomes) {
                    const record = yield* findEvaluationRecord(dataDir, outcome.frameId).pipe(
                      Effect.catchTag("EvaluationStoreWriteError", () => Effect.succeed(undefined)),
                    );
                    if (record !== undefined) {
                      records.set(outcome.frameId, record);
                    }
                  }
                  return buildReplayComparison({
                    evaluator: summary.request.evaluator,
                    records,
                    ratings,
                    replayOutcomes: summary.outcomes,
                    replayLabel: replayVersionLabel(summary.request),
                  });
                }),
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
  Layer.provide(LlmReplayBudgetLive),
);

export const EvaluationReplayNoop = Layer.succeed(EvaluationReplay, {
  run: () => Effect.fail(new EvaluationReplayError({ reason: "replay_disabled" })),
  latestComparison: () => Effect.succeed(undefined),
});
