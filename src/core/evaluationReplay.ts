import { Schema } from "effect";
import { DecisionQuestionsSchema } from "./decision1Questions.ts";

export const ReplayEvaluatorSchema = Schema.Literals(["flash_lite", "decision1"] as const);
export type ReplayEvaluator = Schema.Schema.Type<typeof ReplayEvaluatorSchema>;

export const ReplayQuotaReasonSchema = Schema.Literals([
  "daily_quota",
  "rate_limited",
  "live_busy",
] as const);
export type ReplayQuotaReason = Schema.Schema.Type<typeof ReplayQuotaReasonSchema>;

export const ReplayRunRequestSchema = Schema.Struct({
  evaluator: ReplayEvaluatorSchema,
  modelId: Schema.optional(Schema.String),
  promptVersionId: Schema.optional(Schema.String),
  draftPrompt: Schema.optional(Schema.NonEmptyString),
  questionListVersionId: Schema.optional(Schema.String),
  draftQuestions: Schema.optional(DecisionQuestionsSchema),
});

export type ReplayRunRequest = Schema.Schema.Type<typeof ReplayRunRequestSchema>;

const ZoneCountSchema = Schema.Struct({
  zone: Schema.Literals(["guest", "staff"] as const),
  persons: Schema.Int,
  confidence: Schema.Finite,
});

const EvaluatorErrorSchema = Schema.Struct({
  status: Schema.Literal("error"),
  latencyMs: Schema.optional(Schema.Number),
  costUsdEstimate: Schema.Literal(0),
  reason: Schema.String,
});

const FlashOkSchema = Schema.Struct({
  status: Schema.Literal("ok"),
  latencyMs: Schema.Number,
  costUsdEstimate: Schema.Finite,
  modelId: Schema.String,
  promptVersionId: Schema.String,
  zones: Schema.Array(ZoneCountSchema),
});

const DecisionOkSchema = Schema.Struct({
  status: Schema.Literal("ok"),
  latencyMs: Schema.Number,
  costUsdEstimate: Schema.Finite,
  modelId: Schema.String,
  questionListVersionId: Schema.String,
  answers: Schema.Array(
    Schema.Struct({
      questionId: Schema.String,
      noul: Schema.Finite,
      confidence: Schema.Finite,
    }),
  ),
});

export const ReplayFrameOutcomeSchema = Schema.Union([
  Schema.Struct({
    frameId: Schema.String,
    status: Schema.Literal("ok"),
    evaluator: Schema.Literal("flash_lite"),
    result: Schema.Union([FlashOkSchema, EvaluatorErrorSchema]),
  }),
  Schema.Struct({
    frameId: Schema.String,
    status: Schema.Literal("ok"),
    evaluator: Schema.Literal("decision1"),
    result: Schema.Union([DecisionOkSchema, EvaluatorErrorSchema]),
  }),
  Schema.Struct({
    frameId: Schema.String,
    status: Schema.Literal("error"),
    evaluator: ReplayEvaluatorSchema,
    reason: Schema.String,
  }),
  Schema.Struct({
    frameId: Schema.String,
    status: Schema.Literal("skipped_quota"),
    evaluator: ReplayEvaluatorSchema,
    reason: ReplayQuotaReasonSchema,
  }),
]);

export type ReplayFrameOutcome = Schema.Schema.Type<typeof ReplayFrameOutcomeSchema>;

export const ReplayRunSummarySchema = Schema.Struct({
  runId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  request: ReplayRunRequestSchema,
  outcomes: Schema.Array(ReplayFrameOutcomeSchema),
  quotaStopped: Schema.optional(Schema.String),
});

export type ReplayRunSummary = Schema.Schema.Type<typeof ReplayRunSummarySchema>;

export const replayQuotaMessage = (reason: ReplayQuotaReason): string => {
  if (reason === "daily_quota") {
    return "The daily quota is full. The live evaluator is unchanged.";
  }
  if (reason === "rate_limited") {
    return "The rate limit is full. The live evaluator is unchanged.";
  }
  return "A live call needs the quota. The live evaluator is unchanged.";
};
