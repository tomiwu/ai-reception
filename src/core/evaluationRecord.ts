import { Schema } from "effect";
import type { PersonBox } from "./personFilter.ts";
import { isAlertCandidate, zonePersons } from "./personFilter.ts";
import type { NamedZoneShape } from "./zones.ts";

export const LIVE_EVALUATOR_ID = "flash_lite" as const;

export type EvaluationTrigger = "alert_candidate" | "periodic_sample";

/** USD per one million input tokens (official Decision 1 paid rate). */
export const DECISION1_INPUT_USD_PER_MILLION = 0.1;

/** Approximate Flash-Lite input plus output token price for cost display only. */
export const FLASH_LITE_USD_PER_MILLION = 0.075;

const evaluatorOk = <A extends Schema.Struct.Fields>(fields: A) =>
  Schema.Struct({
    status: Schema.Literal("ok"),
    latencyMs: Schema.Number,
    costUsdEstimate: Schema.Finite,
    ...fields,
  });

const evaluatorError = Schema.Struct({
  status: Schema.Literal("error"),
  latencyMs: Schema.optional(Schema.Number),
  costUsdEstimate: Schema.Literal(0),
  reason: Schema.String,
});

export const YoloxEvaluatorSchema = Schema.Union([
  evaluatorOk({
    modelId: Schema.String,
    guestCount: Schema.Int,
    staffCount: Schema.Int,
    alertCandidate: Schema.Boolean,
  }),
  evaluatorError,
]);

export const FlashLiteZoneSchema = Schema.Struct({
  zone: Schema.Literals(["guest", "staff"] as const),
  persons: Schema.Int,
  confidence: Schema.Finite,
});

export const FlashLiteEvaluatorSchema = Schema.Union([
  evaluatorOk({
    modelId: Schema.String,
    promptVersionId: Schema.String,
    zones: Schema.Array(FlashLiteZoneSchema),
  }),
  evaluatorError,
]);

export const Decision1AnswerSchema = Schema.Struct({
  questionId: Schema.String,
  noul: Schema.Finite,
  confidence: Schema.Finite,
});

export const Decision1EvaluatorSchema = Schema.Union([
  evaluatorOk({
    modelId: Schema.String,
    questionListVersionId: Schema.String,
    answers: Schema.Array(Decision1AnswerSchema),
  }),
  evaluatorError,
]);

export const EvaluationRecordSchema = Schema.Struct({
  frameId: Schema.String,
  at: Schema.Number,
  trigger: Schema.Literals(["alert_candidate", "periodic_sample"] as const),
  liveEvaluator: Schema.Literal(LIVE_EVALUATOR_ID),
  yolox: YoloxEvaluatorSchema,
  flashLite: FlashLiteEvaluatorSchema,
  decision1: Decision1EvaluatorSchema,
});

export type EvaluationRecord = Schema.Schema.Type<typeof EvaluationRecordSchema>;

export const usdFromInputTokens = (tokens: number, usdPerMillion: number): number =>
  (tokens / 1_000_000) * usdPerMillion;

export const flashLiteCostEstimate = (promptTokens: number, candidateTokens: number): number =>
  usdFromInputTokens(promptTokens + candidateTokens, FLASH_LITE_USD_PER_MILLION);

export const yoloxEvaluation = (
  zones: ReadonlyArray<NamedZoneShape>,
  boxes: ReadonlyArray<PersonBox>,
  minConfidence: number,
  staffMinConfidence: number,
  modelId: string,
  latencyMs: number,
): EvaluationRecord["yolox"] => ({
  status: "ok",
  latencyMs,
  costUsdEstimate: 0,
  modelId,
  guestCount: zones
    .filter((named) => named.zone === "guest")
    .reduce((sum, named) => sum + zonePersons(named, boxes, minConfidence, staffMinConfidence), 0),
  staffCount: zones
    .filter((named) => named.zone === "staff")
    .reduce((sum, named) => sum + zonePersons(named, boxes, minConfidence, staffMinConfidence), 0),
  alertCandidate: isAlertCandidate(zones, boxes, minConfidence, staffMinConfidence),
});

export const yoloxEvaluationError = (
  reason: string,
  latencyMs?: number,
): EvaluationRecord["yolox"] => ({
  status: "error",
  costUsdEstimate: 0,
  reason,
  ...(latencyMs === undefined ? {} : { latencyMs }),
});

export const evaluationTrigger = (periodicSample: boolean): EvaluationTrigger =>
  periodicSample ? "periodic_sample" : "alert_candidate";
