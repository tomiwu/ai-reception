import { Schema } from "effect";
import { DecisionQuestionsSchema } from "./decision1Questions.ts";
import type { EvaluationRecord } from "./evaluationRecord.ts";

export const ReplayEvaluatorSchema = Schema.Literals(["flash_lite", "decision1"] as const);
export type ReplayEvaluator = Schema.Schema.Type<typeof ReplayEvaluatorSchema>;

export const ReplayRunRequestSchema = Schema.Struct({
  evaluator: ReplayEvaluatorSchema,
  modelId: Schema.optional(Schema.String),
  promptVersionId: Schema.optional(Schema.String),
  draftPrompt: Schema.optional(Schema.NonEmptyString),
  questionListVersionId: Schema.optional(Schema.String),
  draftQuestions: Schema.optional(DecisionQuestionsSchema),
});

export type ReplayRunRequest = Schema.Schema.Type<typeof ReplayRunRequestSchema>;

export type ReplayFrameOutcome =
  | {
      readonly frameId: string;
      readonly status: "ok";
      readonly evaluator: ReplayEvaluator;
      readonly result: EvaluationRecord["flashLite"] | EvaluationRecord["decision1"];
    }
  | {
      readonly frameId: string;
      readonly status: "error";
      readonly evaluator: ReplayEvaluator;
      readonly reason: string;
    }
  | {
      readonly frameId: string;
      readonly status: "skipped_quota";
      readonly evaluator: ReplayEvaluator;
      readonly reason: string;
    };

export type ReplayRunSummary = {
  readonly runId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly request: ReplayRunRequest;
  readonly outcomes: ReadonlyArray<ReplayFrameOutcome>;
  readonly quotaBlocked: boolean;
};
