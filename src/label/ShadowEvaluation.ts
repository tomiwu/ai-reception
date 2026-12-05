import { Clock, Context, Effect, Fiber, Layer } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import {
  evaluationTrigger,
  flashLiteCostEstimate,
  LIVE_EVALUATOR_ID,
  type EvaluationRecord,
  yoloxEvaluation,
  yoloxEvaluationError,
} from "../core/evaluationRecord.ts";
import type { PersonBox, PersonFilterResult } from "../core/personFilter.ts";
import { configuredZones } from "../core/zones.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import { Decision1Labeler, type Decision1Result } from "./gemini/Decision1Labeler.ts";
import { EvaluationStore } from "./EvaluationStore.ts";
import { Labeler, type LabelerError, type ZoneLabel } from "./Labeler.ts";
import { LlmUsage } from "./LlmUsage.ts";
import { PersonDetector } from "./PersonDetector.ts";

export type ShadowEvaluationInput = {
  readonly frameId: string;
  readonly at: number;
  readonly frameJpeg: Uint8Array;
  readonly filter: PersonFilterResult | undefined;
  readonly boxes: ReadonlyArray<PersonBox> | undefined;
  readonly yoloxLatencyMs: number;
  readonly flashLiteStartedAt: number;
  readonly usageBefore: { readonly promptTokens: number; readonly candidateTokens: number };
  readonly crops: ReadonlyArray<ZoneCrop>;
};

export class ShadowEvaluation extends Context.Service<
  ShadowEvaluation,
  {
    readonly runFlashLiteAndLog: (
      input: ShadowEvaluationInput,
    ) => Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError>;
  }
>()("ShadowEvaluation") {}

const flashLiteResult = (
  labels: ReadonlyArray<ZoneLabel> | undefined,
  error: string | undefined,
  latencyMs: number,
  promptTokens: number,
  candidateTokens: number,
): EvaluationRecord["flashLite"] => {
  if (error !== undefined) {
    return {
      status: "error",
      costUsdEstimate: 0,
      reason: error,
      latencyMs,
    };
  }
  if (labels === undefined || labels.length === 0) {
    return { status: "error", costUsdEstimate: 0, reason: "no_labels", latencyMs };
  }
  const modelId = labels[0]?.model ?? "unknown";
  const promptVersionId = labels.find((label) => label.promptVersion !== undefined)?.promptVersion;
  if (promptVersionId === undefined) {
    return { status: "error", costUsdEstimate: 0, reason: "no_prompt_version", latencyMs };
  }
  return {
    status: "ok",
    latencyMs,
    costUsdEstimate: flashLiteCostEstimate(promptTokens, candidateTokens),
    modelId,
    promptVersionId,
    zones: labels.map((label) => ({
      zone: label.zone,
      persons: label.persons,
      confidence: label.confidence,
    })),
  };
};

const decision1Result = (result: Decision1Result): EvaluationRecord["decision1"] => {
  if (result.ok) {
    return {
      status: "ok",
      latencyMs: result.latencyMs,
      costUsdEstimate: result.costUsdEstimate,
      modelId: result.modelId,
      questionListVersionId: result.questionListVersionId,
      answers: [...result.answers],
    };
  }
  return {
    status: "error",
    costUsdEstimate: 0,
    reason: result.reason,
    ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
  };
};

export const makeShadowEvaluation = () =>
  Layer.effect(
    ShadowEvaluation,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const store = yield* EvaluationStore;
      const decision1 = yield* Decision1Labeler;
      const labeler = yield* Labeler;
      const llmUsage = yield* LlmUsage;
      const detector = yield* PersonDetector;
      const zones = configuredZones(settings);
      const minConfidence = settings.personMinConfidence ?? 0.5;
      const staffMinConfidence = settings.staffMinConfidence ?? 0.2;

      const runFlashLiteAndLog = (
        input: ShadowEvaluationInput,
      ): Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError> =>
        Effect.gen(function* () {
          const decisionFiber = yield* decision1
            .evaluate(input.frameJpeg, input.boxes)
            .pipe(Effect.forkChild);

          const flashOutcome = yield* labeler.label(input.crops).pipe(
            Effect.match({
              onFailure: (error) => ({
                labels: undefined as ReadonlyArray<ZoneLabel> | undefined,
                error: error._tag,
                labelerError: error,
              }),
              onSuccess: (labels) => ({
                labels,
                error: undefined,
                labelerError: undefined,
              }),
            }),
          );

          const usageAfter = yield* llmUsage.snapshot();
          const promptTokens = usageAfter.promptTokens - input.usageBefore.promptTokens;
          const candidateTokens = usageAfter.candidateTokens - input.usageBefore.candidateTokens;
          const flashLatencyMs = (yield* Clock.currentTimeMillis) - input.flashLiteStartedAt;
          const decision1Outcome = yield* Fiber.join(decisionFiber);

          if (input.filter?.decision === "call_llm") {
            const trigger = evaluationTrigger(input.filter.periodicSample);
            const yolox =
              input.boxes === undefined
                ? yoloxEvaluationError("detector_unavailable", input.yoloxLatencyMs)
                : yoloxEvaluation(
                    zones,
                    input.boxes,
                    minConfidence,
                    staffMinConfidence,
                    detector.modelName,
                    input.yoloxLatencyMs,
                  );

            const record: EvaluationRecord = {
              frameId: input.frameId,
              at: input.at,
              trigger,
              liveEvaluator: LIVE_EVALUATOR_ID,
              yolox,
              flashLite: flashLiteResult(
                flashOutcome.labels,
                flashOutcome.error,
                flashLatencyMs,
                promptTokens,
                candidateTokens,
              ),
              decision1: decision1Result(decision1Outcome),
            };
            yield* store.append(record);
          }

          if (flashOutcome.labelerError !== undefined) {
            return yield* Effect.fail(flashOutcome.labelerError);
          }
          return flashOutcome.labels ?? [];
        });

      return { runFlashLiteAndLog };
    }),
  );

export const ShadowEvaluationLive = makeShadowEvaluation();
