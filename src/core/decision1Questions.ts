import { createHash } from "node:crypto";
import { Schema } from "effect";

export const Decision1ImageResolutionSchema = Schema.Literals([
  "low",
  "medium",
  "high",
  "ultra_high",
] as const);
export type Decision1ImageResolution = Schema.Schema.Type<typeof Decision1ImageResolutionSchema>;

const decisionQuestionId = Schema.NonEmptyString.pipe(
  Schema.check(Schema.isMaxLength(64)),
  Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
);

export const DecisionQuestionSchema = Schema.Struct({
  id: decisionQuestionId,
  text: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  role: Schema.Literals(["alert_gate", "info"] as const),
  criteria: Schema.optional(
    Schema.Struct({
      true_description: Schema.optional(Schema.NonEmptyString),
      false_description: Schema.optional(Schema.NonEmptyString),
    }),
  ),
});

export type DecisionQuestion = Schema.Schema.Type<typeof DecisionQuestionSchema>;

// The API keys the answers by question id. Two questions with one id give one answer.
// The API accepts at most 1,000 questions in one request.
export const DecisionQuestionsSchema = Schema.Array(DecisionQuestionSchema).pipe(
  Schema.check(Schema.isMaxLength(1000)),
  Schema.check(
    Schema.makeFilter(
      (questions: ReadonlyArray<DecisionQuestion>) =>
        new Set(questions.map((question) => question.id)).size === questions.length ||
        "question ids must be unique",
    ),
  ),
);

export const DEFAULT_DECISION1_QUESTIONS: ReadonlyArray<DecisionQuestion> = [
  {
    id: "waiting_guest",
    text:
      "Is a person waiting for service at the reception counter? " +
      "Answer no when a person only photographs a QR stand, or looks at a phone away from the counter. " +
      "Those people are not waiting for service.",
    enabled: true,
    role: "alert_gate",
    criteria: {
      true_description: "A person is at the counter and waits for a staff member.",
      false_description:
        "Nobody waits for service, or the person only scans a QR stand or uses a phone away from the counter.",
    },
  },
  {
    id: "staff_present",
    text: "Is a staff member at the desk behind the counter?",
    enabled: true,
    role: "alert_gate",
  },
  {
    id: "passing_by",
    text: "Is every person in view only passing by the reception area without stopping for service?",
    enabled: true,
    role: "info",
  },
  {
    id: "staff_on_phone",
    text: "Is a staff member at the reception desk on a phone call or clearly using a phone?",
    enabled: true,
    role: "info",
  },
];

export const decision1QuestionListVersionId = (
  questions: ReadonlyArray<DecisionQuestion>,
): string =>
  createHash("sha256")
    .update(
      questions
        .filter((question) => question.enabled)
        .map((question) => `${question.id}:${question.text}`)
        .join("|"),
    )
    .digest("hex")
    .slice(0, 12);

export const enabledDecision1Questions = (
  questions: ReadonlyArray<DecisionQuestion>,
): ReadonlyArray<DecisionQuestion> => questions.filter((question) => question.enabled);

// Body for POST /v1beta/decisions. Give only the enabled questions.
export const buildDecision1Request = (input: {
  readonly model: string;
  readonly imageBase64: string;
  readonly questions: ReadonlyArray<DecisionQuestion>;
  readonly resolution: Decision1ImageResolution;
}) => ({
  model: input.model,
  input: [
    {
      type: "image",
      data: input.imageBase64,
      mime_type: "image/jpeg",
      resolution: input.resolution,
    },
  ],
  questions: Object.fromEntries(
    input.questions.map((question) => [
      question.id,
      { type: "noul", instructions: question.text, criteria: question.criteria },
    ]),
  ),
});
