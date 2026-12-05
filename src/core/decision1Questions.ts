import { createHash } from "node:crypto";

export type Decision1QuestionRole = "alert_gate" | "info";

export type Decision1Question = {
  readonly id: string;
  readonly text: string;
  readonly enabled: boolean;
  readonly role: Decision1QuestionRole;
  readonly trueDescription?: string;
  readonly falseDescription?: string;
};

const notWaitingHint =
  "A person who only photographs a QR stand, or who looks at a phone away from the counter, is not waiting for service.";

export const DEFAULT_DECISION1_QUESTIONS: ReadonlyArray<Decision1Question> = [
  {
    id: "waiting_guest",
    role: "alert_gate",
    enabled: true,
    text: `Is a person waiting for service at the reception counter? ${notWaitingHint}`,
    trueDescription: "A person waits at the counter for reception staff.",
    falseDescription: "Nobody waits at the counter for reception staff.",
  },
  {
    id: "staff_present",
    role: "alert_gate",
    enabled: true,
    text: "Is a staff member at the desk behind the counter?",
    trueDescription: "A staff member is at the desk.",
    falseDescription: "No staff member is at the desk.",
  },
  {
    id: "passing_by",
    role: "info",
    enabled: true,
    text: "Is every person in view only passing by without waiting at the counter?",
  },
  {
    id: "staff_on_phone",
    role: "info",
    enabled: true,
    text: "Is a staff member at the desk using a phone instead of serving a guest?",
  },
];

export const decision1QuestionListVersionId = (
  questions: ReadonlyArray<Decision1Question>,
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
  questions: ReadonlyArray<Decision1Question>,
): ReadonlyArray<Decision1Question> => questions.filter((question) => question.enabled);
