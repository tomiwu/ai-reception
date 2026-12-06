import { Clock, Context, Effect, Layer, Result } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { LiveOperatorSettings } from "../config/LiveOperatorSettings.ts";
import {
  type EvaluationRecord,
  flashLiteCostEstimate,
  LIVE_EVALUATOR_DECISION1_ID,
  LIVE_EVALUATOR_ID,
  yoloxEvaluation,
} from "../core/evaluationRecord.ts";
import { LIVE_ALERT_EVALUATOR_DECISION1 } from "../core/operatorSettings.ts";
import type { PersonBox } from "../core/personFilter.ts";
import { configuredZones } from "../core/zones.ts";
import { Decision1Labeler, type Decision1Result } from "./gemini/Decision1Labeler.ts";
import { EvaluationStore } from "./EvaluationStore.ts";
import type { LabelerError, ZoneLabel } from "./Labeler.ts";
import { LlmUsage } from "./LlmUsage.ts";
import { PersonDetector } from "./PersonDetector.ts";

// A frame that the person filter sends to the LLM: an alert candidate or a periodic sample.
export type ShadowFrame = {
  readonly at: number;
  readonly frameJpeg: Uint8Array;
  readonly boxes: ReadonlyArray<PersonBox>;
  readonly detectMs: number;
  readonly periodicSample: boolean;
};

type LiveCall = Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError>;

export class ShadowEvaluation extends Context.Service<
  ShadowEvaluation,
  {
    // Runs the live Flash-Lite call and gives its result unchanged.
    // Then, in the background, runs Decision 1 on the same frame and appends one row.
    readonly withLog: (frame: ShadowFrame, live: LiveCall) => LiveCall;
  }
>()("ShadowEvaluation") {}

const flashLiteEvaluation = (
  result: Result.Result<ReadonlyArray<ZoneLabel>, LabelerError>,
  latencyMs: number,
  tokens: number,
): EvaluationRecord["flashLite"] => {
  const error = (reason: string) => ({
    status: "error" as const,
    costUsdEstimate: 0 as const,
    reason,
    latencyMs,
  });
  if (Result.isFailure(result)) {
    return error(result.failure._tag);
  }
  const labels = result.success;
  const first = labels[0];
  if (first === undefined) {
    return error("no_labels");
  }
  const promptVersionId = labels.find((label) => label.promptVersion !== undefined)?.promptVersion;
  if (promptVersionId === undefined) {
    return error("no_prompt_version");
  }
  return {
    status: "ok",
    latencyMs,
    costUsdEstimate: flashLiteCostEstimate(tokens),
    modelId: first.model,
    promptVersionId,
    zones: labels.map(({ zone, persons, confidence }) => ({ zone, persons, confidence })),
  };
};

const decision1Evaluation = (result: Decision1Result): EvaluationRecord["decision1"] =>
  result.ok
    ? {
        status: "ok",
        latencyMs: result.latencyMs,
        costUsdEstimate: result.costUsdEstimate,
        modelId: result.modelId,
        questionListVersionId: result.questionListVersionId,
        answers: result.answers,
      }
    : {
        status: "error",
        costUsdEstimate: 0,
        reason: result.reason,
        ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
      };

export const makeShadowEvaluation = () =>
  Layer.effect(
    ShadowEvaluation,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const liveOperator = yield* LiveOperatorSettings;
      const store = yield* EvaluationStore;
      const decision1 = yield* Decision1Labeler;
      const llmUsage = yield* LlmUsage;
      const detector = yield* PersonDetector;
      const scope = yield* Effect.scope;
      const zones = configuredZones(settings);
      const minConfidence = settings.personMinConfidence ?? 0.5;
      const staffMinConfidence = settings.staffMinConfidence ?? 0.2;

      const withLog = (frame: ShadowFrame, live: LiveCall): LiveCall =>
        Effect.gen(function* () {
          const usageBefore = yield* llmUsage.totals();
          const startedAt = yield* Clock.currentTimeMillis;
          const result = yield* Effect.result(live);
          const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
          const usageAfter = yield* llmUsage.totals();
          const tokens =
            usageAfter.promptTokens +
            usageAfter.candidateTokens -
            usageBefore.promptTokens -
            usageBefore.candidateTokens;
          const yolox = yoloxEvaluation(
            zones,
            frame.boxes,
            minConfidence,
            staffMinConfidence,
            detector.modelName,
            frame.detectMs,
          );
          const flashLite = flashLiteEvaluation(result, latencyMs, tokens);
          // Decision 1 does not delay the live result and its failure does not change it.
          const operator = yield* liveOperator.snapshot();
          const liveEvaluatorId =
            operator.liveAlertEvaluator === LIVE_ALERT_EVALUATOR_DECISION1
              ? LIVE_EVALUATOR_DECISION1_ID
              : LIVE_EVALUATOR_ID;
          yield* decision1.evaluate(frame.frameJpeg, frame.boxes).pipe(
            Effect.flatMap((answer) =>
              store.append({
                frameId: String(frame.at),
                at: frame.at,
                trigger: frame.periodicSample ? "periodic_sample" : "alert_candidate",
                liveEvaluator: liveEvaluatorId,
                yolox,
                flashLite,
                decision1: decision1Evaluation(answer),
              }),
            ),
            Effect.forkIn(scope),
          );
          return yield* Effect.fromResult(result);
        });

      // With the log off, Decision 1 is not called.
      return { withLog: settings.evaluationStore === "off" ? (_frame, live) => live : withLog };
    }),
  );

export const ShadowEvaluationLive = makeShadowEvaluation();

// Gives the live result only. For tests and setups without the evaluation log.
export const ShadowEvaluationNoop = Layer.succeed(ShadowEvaluation, {
  withLog: (_frame, live) => live,
});
