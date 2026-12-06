import { Schema } from "effect";
import { FeedbackChannelSchema } from "./feedback.ts";

export const EvaluatorMarkSchema = Schema.Struct({
  correct: Schema.Boolean,
});

export const EvaluationTruthSchema = Schema.Struct({
  waitingGuest: Schema.Boolean,
  staffPresent: Schema.Boolean,
});

export const EvaluationRatingSchema = Schema.Struct({
  frameId: Schema.String,
  at: Schema.Number,
  truth: EvaluationTruthSchema,
  evaluators: Schema.Struct({
    yolox: Schema.optionalKey(EvaluatorMarkSchema),
    flash_lite: Schema.optionalKey(EvaluatorMarkSchema),
    decision1: Schema.optionalKey(EvaluatorMarkSchema),
  }),
  channel: FeedbackChannelSchema,
  by: Schema.String,
  source: Schema.Literal("human_explicit"),
});

export type EvaluationRating = Schema.Schema.Type<typeof EvaluationRatingSchema>;
export type EvaluationTruth = Schema.Schema.Type<typeof EvaluationTruthSchema>;
