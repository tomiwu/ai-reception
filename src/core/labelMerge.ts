import type { Zone } from "./zones.ts";

export type LabelSource = "human_explicit" | "human_implicit" | "llm";

export type HumanLabelSource = "human_explicit" | "human_implicit";

export type HumanLabelChannel = "telegram" | "bar_app" | "dashboard" | "service";

export type LlmStoredLabel = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number;
  readonly model: string;
  readonly reused: boolean;
  readonly at: number;
};

export type HumanStoredLabel = {
  readonly frameId: string;
  readonly zone: Zone;
  readonly verdict: "correct" | "wrong";
  readonly persons: number;
  readonly by: string;
  readonly source: HumanLabelSource;
  readonly channel: HumanLabelChannel;
  readonly at: number;
};

export type MergedZoneLabel = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number | undefined;
  readonly model: string | undefined;
  readonly reused: boolean | undefined;
  readonly at: number;
  readonly labelSource: LabelSource;
};

const humanPriority = (source: HumanLabelSource): number => (source === "human_explicit" ? 0 : 1);

const pickHuman = (
  zone: Zone,
  labels: ReadonlyArray<HumanStoredLabel>,
): HumanStoredLabel | undefined => {
  const zoneLabels = labels.filter((label) => label.zone === zone);
  if (zoneLabels.length === 0) {
    return undefined;
  }
  return zoneLabels.slice().sort((left, right) => {
    const rank = humanPriority(left.source) - humanPriority(right.source);
    if (rank !== 0) {
      return rank;
    }
    return right.at - left.at;
  })[0];
};

export const mergeZoneLabels = (
  llm: ReadonlyArray<LlmStoredLabel>,
  human: ReadonlyArray<HumanStoredLabel>,
): ReadonlyArray<MergedZoneLabel> => {
  const zones = new Set<Zone>();
  for (const label of llm) {
    zones.add(label.zone);
  }
  for (const label of human) {
    zones.add(label.zone);
  }
  return [...zones].map((zone) => {
    const humanPick = pickHuman(zone, human);
    if (humanPick !== undefined) {
      return {
        zone,
        persons: humanPick.persons,
        confidence: undefined,
        model: undefined,
        reused: undefined,
        at: humanPick.at,
        labelSource: humanPick.source,
      };
    }
    const llmPick = llm.find((label) => label.zone === zone);
    if (llmPick === undefined) {
      return {
        zone,
        persons: 0,
        confidence: 0,
        model: "unknown",
        reused: false,
        at: 0,
        labelSource: "llm" as const,
      };
    }
    return {
      zone,
      persons: llmPick.persons,
      confidence: llmPick.confidence,
      model: llmPick.model,
      reused: llmPick.reused,
      at: llmPick.at,
      labelSource: "llm" as const,
    };
  });
};
