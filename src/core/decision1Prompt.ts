import {
  DEFAULT_DECISION1_QUESTIONS,
  type DecisionQuestion,
  decision1QuestionListVersionId,
  enabledDecision1Questions,
} from "./decision1Questions.ts";

export const KNOWN_DECISION1_QUESTION_LISTS: ReadonlyMap<
  string,
  ReadonlyArray<DecisionQuestion>
> = new Map([
  [decision1QuestionListVersionId(DEFAULT_DECISION1_QUESTIONS), DEFAULT_DECISION1_QUESTIONS],
]);

export const resolveDecision1Questions = (
  input: {
    readonly questionListVersionId?: string;
    readonly draftQuestions?: ReadonlyArray<DecisionQuestion>;
  },
  known: ReadonlyMap<string, ReadonlyArray<DecisionQuestion>> = KNOWN_DECISION1_QUESTION_LISTS,
):
  | { readonly questions: ReadonlyArray<DecisionQuestion>; readonly questionListVersionId: string }
  | string => {
  if (input.draftQuestions !== undefined) {
    return {
      questions: input.draftQuestions,
      questionListVersionId: decision1QuestionListVersionId(input.draftQuestions),
    };
  }
  if (input.questionListVersionId === undefined) {
    return "missing questionListVersionId or draftQuestions";
  }
  const questions = known.get(input.questionListVersionId);
  if (questions === undefined) {
    return `unknown question list version: ${input.questionListVersionId}`;
  }
  return {
    questions,
    questionListVersionId: input.questionListVersionId,
  };
};

export const decision1QuestionsForCall = (
  questions: ReadonlyArray<DecisionQuestion>,
): ReadonlyArray<DecisionQuestion> => enabledDecision1Questions(questions);
