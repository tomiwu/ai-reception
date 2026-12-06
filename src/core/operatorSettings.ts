import { createHash, randomBytes } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  DecisionQuestionsSchema,
  DEFAULT_DECISION1_QUESTIONS,
  type DecisionQuestion,
} from "./decision1Questions.ts";
import { GEMINI_INSTRUCTION } from "./geminiPrompt.ts";

export const LIVE_ALERT_EVALUATOR_FLASH_LITE = "flash_lite" as const;
export const LIVE_ALERT_EVALUATOR_DECISION1 = "decision1" as const;

export const LiveAlertEvaluatorSchema = Schema.Literals([
  LIVE_ALERT_EVALUATOR_FLASH_LITE,
  LIVE_ALERT_EVALUATOR_DECISION1,
] as const);

export type LiveAlertEvaluator = Schema.Schema.Type<typeof LiveAlertEvaluatorSchema>;

const noulThreshold = Schema.Finite.pipe(
  Schema.check(Schema.isBetween({ minimum: 0.01, maximum: 0.99 })),
);

export const OperatorAlertThresholdsSchema = Schema.Struct({
  // A noul value at or above this limit counts as YES.
  noulYesMin: noulThreshold.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(0.5)),
  ),
});

export type OperatorAlertThresholds = Schema.Schema.Type<typeof OperatorAlertThresholdsSchema>;

export const OperatorSettingsPayloadSchema = Schema.Struct({
  liveAlertEvaluator: LiveAlertEvaluatorSchema.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(LIVE_ALERT_EVALUATOR_FLASH_LITE)),
  ),
  flashLitePrompt: Schema.NonEmptyString.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed(GEMINI_INSTRUCTION)),
  ),
  decision1Questions: DecisionQuestionsSchema.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(Effect.succeed([...DEFAULT_DECISION1_QUESTIONS])),
  ),
  thresholds: OperatorAlertThresholdsSchema.pipe(
    Schema.optional,
    Schema.withDecodingDefaultType(
      Effect.succeed({ noulYesMin: 0.5 } satisfies OperatorAlertThresholds),
    ),
  ),
});

export type OperatorSettingsPayload = Schema.Schema.Type<typeof OperatorSettingsPayloadSchema>;

export const OperatorSettingsVersionKindSchema = Schema.Literals(["save", "rollback"] as const);

export const OperatorSettingsVersionSchema = Schema.Struct({
  id: Schema.String.pipe(Schema.check(Schema.isMinLength(8)), Schema.check(Schema.isMaxLength(16))),
  createdAt: Schema.Number,
  note: Schema.optional(Schema.String),
  kind: OperatorSettingsVersionKindSchema,
  rollbackFrom: Schema.optional(Schema.String),
  settings: OperatorSettingsPayloadSchema,
});

export type OperatorSettingsVersion = Schema.Schema.Type<typeof OperatorSettingsVersionSchema>;

export const OperatorSettingsLivePointerSchema = Schema.Struct({
  versionId: Schema.String,
});

export const flashLitePromptVersionId = (prompt: string): string =>
  createHash("sha256").update(prompt).digest("hex").slice(0, 12);

export const defaultOperatorSettingsPayload = (): OperatorSettingsPayload => ({
  liveAlertEvaluator: LIVE_ALERT_EVALUATOR_FLASH_LITE,
  flashLitePrompt: GEMINI_INSTRUCTION,
  decision1Questions: [...DEFAULT_DECISION1_QUESTIONS],
  thresholds: { noulYesMin: 0.5 },
});

export const newOperatorSettingsVersionId = (now: number): string =>
  createHash("sha256")
    .update(`${now}:${randomBytes(8).toString("hex")}`)
    .digest("hex")
    .slice(0, 10);

export const noulCountsAsYes = (noul: number, thresholds: OperatorAlertThresholds): boolean =>
  noul >= (thresholds.noulYesMin ?? 0.5);

const gateWantsYes = (question: DecisionQuestion): boolean => question.id === "waiting_guest";

export const decision1GateSatisfied = (
  question: DecisionQuestion,
  noul: number,
  thresholds: OperatorAlertThresholds,
): boolean => {
  const yes = noulCountsAsYes(noul, thresholds);
  return gateWantsYes(question) ? yes : !yes;
};

// Only enabled alert_gate questions decide an alert. Missing answers are incomplete.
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
    if (!decision1GateSatisfied(question, noul, thresholds)) {
      return "block";
    }
  }
  return gates.length === 0 ? "block" : "send";
};
