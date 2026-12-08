import type { ExplicitAction } from "./alertOutcome.ts";
import type { EvaluationRecord } from "./evaluationRecord.ts";
import type { EvaluationRating, EvaluationTruth } from "./evaluationRating.ts";

export type EvaluatorTriplet = {
  readonly waitingGuest: boolean | undefined;
  readonly staffPresent: boolean | undefined;
};

export const NOUL_YES_THRESHOLD = 0.5;

export const noulYes = (noul: number): boolean => noul >= NOUL_YES_THRESHOLD;

export const yoloxTriplet = (yolox: EvaluationRecord["yolox"]): EvaluatorTriplet =>
  yolox.status === "ok"
    ? {
        waitingGuest: yolox.guestCount >= 1,
        staffPresent: yolox.staffCount >= 1,
      }
    : { waitingGuest: undefined, staffPresent: undefined };

const zonePersons = (
  zones: ReadonlyArray<{ readonly zone: "guest" | "staff"; readonly persons: number }>,
  zone: "guest" | "staff",
): number | undefined => zones.find((entry) => entry.zone === zone)?.persons;

export const flashLiteTriplet = (flashLite: EvaluationRecord["flashLite"]): EvaluatorTriplet =>
  flashLite.status === "ok"
    ? {
        waitingGuest: (zonePersons(flashLite.zones, "guest") ?? 0) >= 1,
        staffPresent: (zonePersons(flashLite.zones, "staff") ?? 0) >= 1,
      }
    : { waitingGuest: undefined, staffPresent: undefined };

const decisionAnswer = (
  decision1: EvaluationRecord["decision1"],
  questionId: string,
): number | undefined => {
  if (decision1.status !== "ok") {
    return undefined;
  }
  return decision1.answers.find((answer) => answer.questionId === questionId)?.noul;
};

export const decision1Triplet = (decision1: EvaluationRecord["decision1"]): EvaluatorTriplet => {
  const waiting = decisionAnswer(decision1, "waiting_guest");
  const staff = decisionAnswer(decision1, "staff_present");
  return {
    waitingGuest: waiting === undefined ? undefined : noulYes(waiting),
    staffPresent: staff === undefined ? undefined : noulYes(staff),
  };
};

const tripletsOf = (record: EvaluationRecord): ReadonlyArray<EvaluatorTriplet> => [
  yoloxTriplet(record.yolox),
  flashLiteTriplet(record.flashLite),
  decision1Triplet(record.decision1),
];

const fieldDisagrees = (values: ReadonlyArray<boolean | undefined>): boolean => {
  const set = new Set<boolean>();
  for (const value of values) {
    if (value === undefined) {
      continue;
    }
    set.add(value);
    if (set.size > 1) {
      return true;
    }
  }
  return false;
};

export const hasEvaluatorDisagreement = (record: EvaluationRecord): boolean => {
  const triplets = tripletsOf(record);
  return (
    fieldDisagrees(triplets.map((item) => item.waitingGuest)) ||
    fieldDisagrees(triplets.map((item) => item.staffPresent))
  );
};

export const tripletMatchesTruth = (
  triplet: EvaluatorTriplet,
  truth: EvaluationTruth,
): boolean | undefined => {
  if (triplet.waitingGuest === undefined || triplet.staffPresent === undefined) {
    return undefined;
  }
  return triplet.waitingGuest === truth.waitingGuest && triplet.staffPresent === truth.staffPresent;
};

export const buildEvaluatorMarks = (
  record: EvaluationRecord,
  truth: EvaluationTruth,
): EvaluationRating["evaluators"] => {
  const mark = (triplet: EvaluatorTriplet): { readonly correct: boolean } | undefined => {
    const matches = tripletMatchesTruth(triplet, truth);
    return matches === undefined ? undefined : { correct: matches };
  };
  const yolox = mark(yoloxTriplet(record.yolox));
  const flashLite = mark(flashLiteTriplet(record.flashLite));
  const decision1 = mark(decision1Triplet(record.decision1));
  return {
    ...(yolox === undefined ? {} : { yolox }),
    ...(flashLite === undefined ? {} : { flash_lite: flashLite }),
    ...(decision1 === undefined ? {} : { decision1 }),
  };
};

// Manual marks from the dashboard override auto marks for the same evaluator keys.
export const evaluatorMarksForSave = (
  record: EvaluationRecord,
  truth: EvaluationTruth,
  overrides?: EvaluationRating["evaluators"],
): EvaluationRating["evaluators"] => {
  const base = buildEvaluatorMarks(record, truth);
  return {
    ...base,
    ...(overrides?.yolox === undefined ? {} : { yolox: overrides.yolox }),
    ...(overrides?.flash_lite === undefined ? {} : { flash_lite: overrides.flash_lite }),
    ...(overrides?.decision1 === undefined ? {} : { decision1: overrides.decision1 }),
  };
};

export const disagreesWithHumanTruth = (
  record: EvaluationRecord,
  truth: EvaluationTruth,
): boolean => tripletsOf(record).some((triplet) => tripletMatchesTruth(triplet, truth) === false);

export const hasDisagreement = (
  record: EvaluationRecord,
  storedRating?: EvaluationRating,
): boolean =>
  hasEvaluatorDisagreement(record) ||
  (storedRating !== undefined && disagreesWithHumanTruth(record, storedRating.truth));

export type EvaluationListFilters = {
  readonly fromAt?: number;
  readonly toAt?: number;
  readonly disagreementOnly?: boolean;
  readonly rated?: boolean;
  readonly unrated?: boolean;
};

export const applyEvaluationFilters = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
  filters: EvaluationListFilters,
): ReadonlyArray<EvaluationRecord> =>
  rows.filter((row) => {
    if (filters.fromAt !== undefined && row.at < filters.fromAt) {
      return false;
    }
    if (filters.toAt !== undefined && row.at > filters.toAt) {
      return false;
    }
    const stored = ratings.get(row.frameId);
    const rated = stored !== undefined;
    if (filters.rated === true && !rated) {
      return false;
    }
    if (filters.unrated === true && rated) {
      return false;
    }
    if (filters.disagreementOnly === true && !hasDisagreement(row, stored)) {
      return false;
    }
    return true;
  });

export const compareEvaluationRows = (
  left: EvaluationRecord,
  right: EvaluationRecord,
  leftRating: EvaluationRating | undefined,
  rightRating: EvaluationRating | undefined,
): number => {
  const leftDisagree = hasDisagreement(left, leftRating);
  const rightDisagree = hasDisagreement(right, rightRating);
  if (leftDisagree !== rightDisagree) {
    return leftDisagree ? -1 : 1;
  }
  return right.at - left.at;
};

export const sortEvaluationRows = (
  rows: ReadonlyArray<EvaluationRecord>,
  ratings: ReadonlyMap<string, EvaluationRating>,
): ReadonlyArray<EvaluationRecord> =>
  [...rows].sort((left, right) =>
    compareEvaluationRows(left, right, ratings.get(left.frameId), ratings.get(right.frameId)),
  );

export const humanTruthFromTelegram = (
  action: Extract<ExplicitAction, "coming" | "false_alert">,
  guestPersonsOnFrame: number,
): EvaluationTruth => {
  if (action === "coming") {
    return { waitingGuest: true, staffPresent: false };
  }
  if (guestPersonsOnFrame >= 1) {
    return { waitingGuest: true, staffPresent: true };
  }
  return { waitingGuest: false, staffPresent: false };
};
