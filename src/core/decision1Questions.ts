import { Schema } from "effect";

export const decisionQuestionRole = Schema.Literals(["alert_gate", "info"] as const);
export type DecisionQuestionRole = Schema.Schema.Type<typeof decisionQuestionRole>;

export const decisionQuestionId = Schema.NonEmptyString.pipe(
  Schema.check(Schema.isMaxLength(64)),
  Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
);

const optionalCriteria = Schema.Struct({
  true_description: Schema.optional(Schema.NonEmptyString),
  false_description: Schema.optional(Schema.NonEmptyString),
}).pipe(Schema.optional);

export const DecisionQuestionSchema = Schema.Struct({
  id: decisionQuestionId,
  text: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  role: decisionQuestionRole,
  criteria: optionalCriteria,
});

export type DecisionQuestion = Schema.Schema.Type<typeof DecisionQuestionSchema>;

const waitingGuestInstructions =
  "Is a person waiting for service at the reception counter? " +
  "Answer no when a person only photographs a QR stand, or looks at a phone away from the counter. " +
  "Those people are not waiting for service.";

const defaultCriteriaWaitingGuest = {
  true_description: "A person is at the counter and waits for a staff member.",
  false_description:
    "Nobody waits for service, or the person only scans a QR stand or uses a phone away from the counter.",
} as const;

export const DEFAULT_DECISION1_QUESTIONS: ReadonlyArray<DecisionQuestion> = [
  {
    id: "waiting_guest",
    text: waitingGuestInstructions,
    enabled: true,
    role: "alert_gate",
    criteria: defaultCriteriaWaitingGuest,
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

export const enabledDecision1Questions = (
  configured: ReadonlyArray<DecisionQuestion> | undefined,
): ReadonlyArray<DecisionQuestion> => {
  const list = configured ?? DEFAULT_DECISION1_QUESTIONS;
  return list.filter((item) => item.enabled);
};

export type Decision1NoulQuestion = {
  readonly type: "noul";
  readonly instructions: string;
  readonly criteria?:
    | {
        readonly true_description?: string | undefined;
        readonly false_description?: string | undefined;
      }
    | undefined;
};

export const decision1QuestionsForApi = (
  questions: ReadonlyArray<DecisionQuestion>,
): Record<string, Decision1NoulQuestion> => {
  const out: Record<string, Decision1NoulQuestion> = {};
  for (const question of questions) {
    out[question.id] =
      question.criteria === undefined
        ? { type: "noul", instructions: question.text }
        : { type: "noul", instructions: question.text, criteria: question.criteria };
  }
  return out;
};

export type Decision1ImageResolution = "low" | "medium" | "high" | "ultra_high";

export type Decision1ImageBlock = {
  readonly type: "image";
  readonly data: string;
  readonly mime_type: "image/jpeg";
  readonly resolution: Decision1ImageResolution;
};

export const buildDecision1Request = (input: {
  readonly model: string;
  readonly imageBase64: string;
  readonly questions: ReadonlyArray<DecisionQuestion>;
  readonly resolution: Decision1ImageResolution;
}): {
  readonly model: string;
  readonly input: ReadonlyArray<Decision1ImageBlock>;
  readonly questions: Record<string, Decision1NoulQuestion>;
} => {
  const enabled = enabledDecision1Questions(input.questions);
  return {
    model: input.model,
    input: [
      {
        type: "image",
        data: input.imageBase64,
        mime_type: "image/jpeg",
        resolution: input.resolution,
      },
    ],
    questions: decision1QuestionsForApi(enabled),
  };
};
