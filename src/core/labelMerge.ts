import { Effect, Schema } from "effect";
import type { Zone } from "./zones.ts";

const ZoneName = Schema.Literals(["guest", "staff"] as const);

const finite = Schema.Finite;

export const LlmStoredLabelSchema = Schema.Struct({
  zone: ZoneName,
  persons: finite,
  confidence: finite,
  model: Schema.String,
  reused: Schema.Boolean,
  at: finite,
  source: Schema.optional(Schema.Literals(["llm", "person_filter", "local"] as const)),
  promptVersion: Schema.optional(Schema.String),
});

export type LlmStoredLabel = Schema.Schema.Type<typeof LlmStoredLabelSchema>;

export const HumanStoredLabelSchema = Schema.Struct({
  frameId: Schema.String,
  zone: ZoneName,
  verdict: Schema.Literals(["correct", "wrong"] as const),
  persons: finite,
  by: Schema.String,
  // Old human labels have no source. They count as explicit.
  source: Schema.Literals(["human_explicit", "human_implicit"] as const).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("human_explicit" as const)),
  ),
  channel: Schema.Literals(["telegram", "bar_app", "dashboard", "service"] as const),
  at: finite,
});

export type HumanStoredLabel = Schema.Schema.Type<typeof HumanStoredLabelSchema>;

export type LabelSource = HumanStoredLabel["source"] | "llm" | "person_filter" | "local";

export type MergedZoneLabel = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number | undefined;
  readonly model: string | undefined;
  readonly reused: boolean | undefined;
  readonly at: number;
  readonly labelSource: LabelSource;
};

const humanRank = (source: HumanStoredLabel["source"]): number =>
  source === "human_explicit" ? 0 : 1;

const pickHuman = (
  zone: Zone,
  labels: ReadonlyArray<HumanStoredLabel>,
): HumanStoredLabel | undefined => {
  const matches = labels.filter((label) => label.zone === zone);
  return matches.slice().sort((left, right) => {
    const rank = humanRank(left.source) - humanRank(right.source);
    if (rank !== 0) {
      return rank;
    }
    return right.at - left.at;
  })[0];
};

const fromHuman = (label: HumanStoredLabel): MergedZoneLabel => ({
  zone: label.zone,
  persons: label.persons,
  confidence: undefined,
  model: undefined,
  reused: undefined,
  at: label.at,
  labelSource: label.source,
});

const fromLlm = (label: LlmStoredLabel): MergedZoneLabel => ({
  zone: label.zone,
  persons: label.persons,
  confidence: label.confidence,
  model: label.model,
  reused: label.reused,
  at: label.at,
  labelSource: label.source === "person_filter" || label.source === "local" ? label.source : "llm",
});

// human_explicit, then human_implicit, then llm. Newest time wins inside one source.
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
  const merged: Array<MergedZoneLabel> = [];
  for (const zone of zones) {
    const humanPick = pickHuman(zone, human);
    if (humanPick !== undefined) {
      merged.push(fromHuman(humanPick));
      continue;
    }
    const llmPick = llm.find((label) => label.zone === zone);
    if (llmPick !== undefined) {
      merged.push(fromLlm(llmPick));
    }
  }
  return merged;
};
