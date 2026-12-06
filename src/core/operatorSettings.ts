import { Effect, Schema } from "effect";
import {
  DEFAULT_DECISION1_QUESTIONS,
  type DecisionQuestion,
  DecisionQuestionsSchema,
} from "./decision1Questions.ts";
import { GEMINI_INSTRUCTION } from "./geminiPrompt.ts";

export const LIVE_ALERT_EVALUATOR_FLASH_LITE = "flash_lite" as const;
export const LIVE_ALERT_EVALUATOR_DECISION1 = "decision1" as const;

export const LiveAlertEvaluatorSchema = Schema.Literals([
  LIVE_ALERT_EVALUATOR_FLASH_LITE,
  LIVE_ALERT_EVALUATOR_DECISION1,
] as const);

export const OperatorAlertThresholdsSchema = Schema.Struct({
  // A noul value at or above this limit counts as YES.
  noulYesMin: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0.01, maximum: 0.99 }))),
});

export type OperatorAlertThresholds = Schema.Schema.Type<typeof OperatorAlertThresholdsSchema>;

const DEFAULT_THRESHOLDS: OperatorAlertThresholds = { noulYesMin: 0.5 };

export const OperatorSettingsPayloadSchema = Schema.Struct({
  liveAlertEvaluator: LiveAlertEvaluatorSchema.pipe(
    Schema.withDecodingDefaultType(Effect.succeed(LIVE_ALERT_EVALUATOR_FLASH_LITE)),
  ),
  flashLitePrompt: Schema.NonEmptyString.pipe(
    Schema.withDecodingDefaultType(Effect.succeed(GEMINI_INSTRUCTION)),
  ),
  decision1Questions: DecisionQuestionsSchema.pipe(
    Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_DECISION1_QUESTIONS)),
  ),
  thresholds: OperatorAlertThresholdsSchema.pipe(
    Schema.withDecodingDefaultType(Effect.succeed(DEFAULT_THRESHOLDS)),
  ),
});

export type OperatorSettingsPayload = Schema.Schema.Type<typeof OperatorSettingsPayloadSchema>;

export const defaultOperatorSettingsPayload = (): OperatorSettingsPayload => ({
  liveAlertEvaluator: LIVE_ALERT_EVALUATOR_FLASH_LITE,
  flashLitePrompt: GEMINI_INSTRUCTION,
  decision1Questions: DEFAULT_DECISION1_QUESTIONS,
  thresholds: DEFAULT_THRESHOLDS,
});

export const OperatorSettingsVersionKindSchema = Schema.Literals(["save", "rollback"] as const);

// Hex only, so a version id is safe to use as a file name.
export const OperatorSettingsVersionIdSchema = Schema.String.pipe(
  Schema.check(Schema.isMinLength(8)),
  Schema.check(Schema.isMaxLength(16)),
  Schema.check(Schema.isPattern(/^[0-9a-f]+$/)),
);

// A save must include every field. An omitted field must not become the default.
export const OperatorSettingsWriteSchema = Schema.Struct({
  liveAlertEvaluator: LiveAlertEvaluatorSchema,
  flashLitePrompt: Schema.NonEmptyString,
  decision1Questions: DecisionQuestionsSchema,
  thresholds: OperatorAlertThresholdsSchema,
});

export const OperatorSettingsVersionSchema = Schema.Struct({
  id: OperatorSettingsVersionIdSchema,
  createdAt: Schema.Number,
  note: Schema.optional(Schema.String),
  kind: OperatorSettingsVersionKindSchema,
  rollbackFrom: Schema.optional(Schema.String),
  settings: OperatorSettingsPayloadSchema,
});

export type OperatorSettingsVersion = Schema.Schema.Type<typeof OperatorSettingsVersionSchema>;

export const noulCountsAsYes = (noul: number, thresholds: OperatorAlertThresholds): boolean =>
  noul >= thresholds.noulYesMin;

// The schema has no expected answer per question.
// Thus "waiting_guest" must be YES and each other alert_gate question must be NO.
const gateWantsYes = (question: DecisionQuestion): boolean => question.id === "waiting_guest";

// Only enabled alert_gate questions decide an alert. A missing answer gives "incomplete".
// With no enabled alert_gate question, the alert is blocked.
export const decision1AlertDecision = (
  questions: ReadonlyArray<DecisionQuestion>,
  answers: ReadonlyArray<{ readonly questionId: string; readonly noul: number }>,
  thresholds: OperatorAlertThresholds,
): "send" | "block" | "incomplete" => {
  const byId = new Map(answers.map((answer) => [answer.questionId, answer.noul]));
  const gates = questions.filter((question) => question.enabled && question.role === "alert_gate");
  for (const question of gates) {
    const noul = byId.get(question.id);
    if (noul === undefined) {
      return "incomplete";
    }
    if (noulCountsAsYes(noul, thresholds) !== gateWantsYes(question)) {
      return "block";
    }
  }
  return gates.length === 0 ? "block" : "send";
};
