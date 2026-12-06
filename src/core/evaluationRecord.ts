import { Schema } from "effect";
import { isAlertCandidate, type PersonBox, zonePersons } from "./personFilter.ts";
import type { NamedZoneShape } from "./zones.ts";

// The evaluator that decides the alert. The other evaluators are recorded only.
export const LIVE_EVALUATOR_ID = "flash_lite" as const;
export const LIVE_EVALUATOR_DECISION1_ID = "decision1" as const;

export const LiveEvaluatorIdSchema = Schema.Literals([
  LIVE_EVALUATOR_ID,
  LIVE_EVALUATOR_DECISION1_ID,
] as const);

// USD per one million input tokens (Decision 1 paid rate).
export const DECISION1_INPUT_USD_PER_MILLION = 0.1;

// Approximate Flash-Lite price for input plus output tokens. For the cost estimate only.
const FLASH_LITE_USD_PER_MILLION = 0.075;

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

const evaluator = <A extends Schema.Struct.Fields>(fields: A) =>
  Schema.Union([evaluatorOk(fields), evaluatorError]);

export const EvaluationRecordSchema = Schema.Struct({
  frameId: Schema.String,
  at: Schema.Number,
  trigger: Schema.Literals(["alert_candidate", "periodic_sample"] as const),
  liveEvaluator: LiveEvaluatorIdSchema,
  yolox: evaluator({
    modelId: Schema.String,
    guestCount: Schema.Int,
    staffCount: Schema.Int,
    alertCandidate: Schema.Boolean,
  }),
  flashLite: evaluator({
    modelId: Schema.String,
    promptVersionId: Schema.String,
    zones: Schema.Array(
      Schema.Struct({
        zone: Schema.Literals(["guest", "staff"] as const),
        persons: Schema.Int,
        confidence: Schema.Finite,
      }),
    ),
  }),
  decision1: evaluator({
    modelId: Schema.String,
    questionListVersionId: Schema.String,
    answers: Schema.Array(
      Schema.Struct({
        questionId: Schema.String,
        noul: Schema.Finite,
        confidence: Schema.Finite,
      }),
    ),
  }),
});

export type EvaluationRecord = Schema.Schema.Type<typeof EvaluationRecordSchema>;

export const usdFromInputTokens = (tokens: number, usdPerMillion: number): number =>
  (tokens / 1_000_000) * usdPerMillion;

export const flashLiteCostEstimate = (tokens: number): number =>
  usdFromInputTokens(tokens, FLASH_LITE_USD_PER_MILLION);

export const yoloxEvaluation = (
  zones: ReadonlyArray<NamedZoneShape>,
  boxes: ReadonlyArray<PersonBox>,
  minConfidence: number,
  staffMinConfidence: number,
  modelId: string,
  latencyMs: number,
): EvaluationRecord["yolox"] => {
  const count = (zone: NamedZoneShape["zone"]) =>
    zones
      .filter((named) => named.zone === zone)
      .reduce(
        (sum, named) => sum + zonePersons(named, boxes, minConfidence, staffMinConfidence),
        0,
      );
  return {
    status: "ok",
    latencyMs,
    costUsdEstimate: 0,
    modelId,
    guestCount: count("guest"),
    staffCount: count("staff"),
    alertCandidate: isAlertCandidate(zones, boxes, minConfidence, staffMinConfidence),
  };
};
