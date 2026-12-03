import type { CountDatasetClass } from "./dataset/types.ts";
import { mergeZoneLabels } from "./labelMerge.ts";
import type { ReceptionState } from "./receptionState.ts";
import type { ShadowRecord, ShadowRecordView, ShadowZoneSnapshot } from "./shadowRecord.ts";
import { countClassOf, labelOf, onePlus, RECEPTION_STATE_ORDER } from "./shadowRecord.ts";
import type { Zone } from "./zones.ts";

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

const emptyMatrix = () => ({
  "0": { "0": 0, "1": 0, "2+": 0 },
  "1": { "0": 0, "1": 0, "2+": 0 },
  "2+": { "0": 0, "1": 0, "2+": 0 },
});

const metricsForPairs = (
  pairs: ReadonlyArray<{ readonly llm: ShadowZoneSnapshot; readonly local: ShadowZoneSnapshot }>,
): ShadowZoneMetrics => {
  let agree = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const matrix = emptyMatrix();
  for (const { llm, local } of pairs) {
    const truth = countClassOf(llm.persons);
    const pred = countClassOf(local.persons);
    if (truth === pred) {
      agree += 1;
    }
    matrix[truth][pred] += 1;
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
    confusion: { matrix },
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

// Human review wins over the LLM when a guest label exists for the frame.
const guestTruthPersons = (record: ShadowRecordView): number | undefined => {
  const llm = labelOf(record.llm, "guest");
  const human = (record.human ?? []).filter((label) => label.zone === "guest");
  if (human.length === 0) {
    return llm?.persons;
  }
  const llmLabels =
    llm === undefined
      ? []
      : [
          {
            zone: "guest" as const,
            persons: llm.persons,
            confidence: llm.confidence,
            model: llm.model,
            reused: llm.reused === true,
            at: record.at,
          },
        ];
  return mergeZoneLabels(llmLabels, human).find((label) => label.zone === "guest")?.persons;
};

const guestWaitingOccupiedRecall = (records: ReadonlyArray<ShadowRecordView>): number => {
  let tp = 0;
  let fn = 0;
  for (const record of records) {
    if (record.receptionState !== "GUEST_WAITING") {
      continue;
    }
    const persons = guestTruthPersons(record);
    const local = labelOf(record.local ?? [], "guest");
    if (persons === undefined || local === undefined || !onePlus(persons)) {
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

export const buildShadowReport = (records: ReadonlyArray<ShadowRecordView>): ShadowReport => {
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
    // A local-only frame has no LLM label. It is not an agreement sample.
    if (record.local === undefined || record.chosen === "local") {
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
