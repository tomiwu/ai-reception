import type { CountDatasetClass } from "./dataset/types.ts";
import { countClassOf, labelOf, onePlus, RECEPTION_STATE_ORDER } from "./shadowRecord.ts";
import type { ShadowRecord, ShadowZoneSnapshot } from "./shadowRecord.ts";
import type { ReceptionState } from "./receptionState.ts";
import type { Zone } from "./zones.ts";

const COUNT_CLASSES: ReadonlyArray<CountDatasetClass> = ["0", "1", "2+"];

export type TripleConfusion = {
  readonly matrix: Readonly<Record<CountDatasetClass, Readonly<Record<CountDatasetClass, number>>>>;
};

export type ShadowZoneMetrics = {
  readonly count: number;
  readonly agreementRate: number;
  readonly precision1Plus: number;
  readonly recall1Plus: number;
  readonly f11Plus: number;
  readonly confusion: TripleConfusion;
};

export type ShadowStateMetrics = {
  readonly state: ReceptionState;
  readonly zones: Readonly<Partial<Record<Zone, ShadowZoneMetrics>>>;
};

export type ShadowReport = {
  readonly frames: number;
  readonly states: ReadonlyArray<ShadowStateMetrics>;
  readonly guestWaitingOccupiedRecall: number;
};

const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);

const emptyConfusion = (): TripleConfusion => {
  const matrix = Object.fromEntries(
    COUNT_CLASSES.map((row) => [row, Object.fromEntries(COUNT_CLASSES.map((col) => [col, 0]))]),
  ) as TripleConfusion["matrix"];
  return { matrix };
};

const bumpConfusion = (
  confusion: TripleConfusion,
  truth: CountDatasetClass,
  pred: CountDatasetClass,
) => {
  const row = confusion.matrix[truth];
  if (row !== undefined) {
    const cell = row[pred];
    if (cell !== undefined) {
      (row as { [k: string]: number })[pred] = cell + 1;
    }
  }
};

const metricsForPairs = (
  pairs: ReadonlyArray<{ readonly llm: ShadowZoneSnapshot; readonly local: ShadowZoneSnapshot }>,
): ShadowZoneMetrics => {
  let agree = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const confusion = emptyConfusion();
  for (const { llm, local } of pairs) {
    if (countClassOf(llm.persons) === countClassOf(local.persons)) {
      agree += 1;
    }
    bumpConfusion(confusion, countClassOf(llm.persons), countClassOf(local.persons));
    const llmPlus = onePlus(llm.persons);
    const localPlus = onePlus(local.persons);
    if (llmPlus) {
      if (localPlus) {
        tp += 1;
      } else {
        fn += 1;
      }
    } else if (localPlus) {
      fp += 1;
    }
  }
  const count = pairs.length;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    count,
    agreementRate: ratio(agree, count),
    precision1Plus: precision,
    recall1Plus: recall,
    f11Plus: ratio(2 * precision * recall, precision + recall),
    confusion,
  };
};

const zonePairs = (
  records: ReadonlyArray<ShadowRecord>,
  state: ReceptionState,
  zone: Zone,
): ReadonlyArray<{ readonly llm: ShadowZoneSnapshot; readonly local: ShadowZoneSnapshot }> =>
  records.flatMap((record) => {
    if (record.receptionState !== state) {
      return [];
    }
    const llm = labelOf(record.llm, zone);
    const local = labelOf(record.local ?? [], zone);
    return llm === undefined || local === undefined ? [] : [{ llm, local }];
  });

const guestWaitingOccupiedRecall = (records: ReadonlyArray<ShadowRecord>): number => {
  let tp = 0;
  let fn = 0;
  for (const record of records) {
    if (record.receptionState !== "GUEST_WAITING") {
      continue;
    }
    const llm = labelOf(record.llm, "guest");
    const local = labelOf(record.local ?? [], "guest");
    if (llm === undefined || local === undefined || !onePlus(llm.persons)) {
      continue;
    }
    if (onePlus(local.persons)) {
      tp += 1;
    } else {
      fn += 1;
    }
  }
  return ratio(tp, tp + fn);
};

export const buildShadowReport = (records: ReadonlyArray<ShadowRecord>): ShadowReport => {
  const zones: ReadonlyArray<Zone> = ["guest", "staff"];
  const states = RECEPTION_STATE_ORDER.map((state) => {
    const byZone: Partial<Record<Zone, ShadowZoneMetrics>> = {};
    for (const zone of zones) {
      const pairs = zonePairs(records, state, zone);
      if (pairs.length > 0) {
        byZone[zone] = metricsForPairs(pairs);
      }
    }
    return { state, zones: byZone };
  });
  return {
    frames: records.length,
    states,
    guestWaitingOccupiedRecall: guestWaitingOccupiedRecall(records),
  };
};

export const overallAgreementRate = (records: ReadonlyArray<ShadowRecord>): number => {
  let agree = 0;
  let total = 0;
  for (const record of records) {
    if (record.local === undefined) {
      continue;
    }
    for (const zone of ["guest", "staff"] as const) {
      const agreed = record.agree[zone];
      if (agreed === undefined) {
        continue;
      }
      total += 1;
      if (agreed) {
        agree += 1;
      }
    }
  }
  return ratio(agree, total);
};
