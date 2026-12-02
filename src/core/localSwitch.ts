import type { PersonFilterResult } from "./personFilter.ts";
import type { Zone } from "./zones.ts";

export type LocalZoneLabelView = {
  readonly zone: Zone;
  readonly persons: number;
  readonly confidence: number;
};

export type LocalSwitchDecision = "use_local" | "ask_llm";

export type LocalSwitchInput = {
  readonly zones: ReadonlyArray<Zone>;
  // Undefined means the local model failed.
  readonly local: ReadonlyArray<LocalZoneLabelView> | undefined;
  readonly localMinConfidence: number;
  readonly personFilter: PersonFilterResult | undefined;
};

const guestHasPerson = (labels: ReadonlyArray<LocalZoneLabelView>): boolean => {
  const guest = labels.find((label) => label.zone === "guest");
  return guest !== undefined && guest.persons > 0;
};

export const decideLocalSwitch = (input: LocalSwitchInput): LocalSwitchDecision => {
  const labels = input.local;
  if (labels === undefined) {
    return "ask_llm";
  }
  // A skipped empty guest zone may keep a low local confidence. An occupied guest zone may not.
  const allowLow = input.personFilter?.decision === "skip_empty" && !guestHasPerson(labels);
  for (const zone of input.zones) {
    const label = labels.find((item) => item.zone === zone);
    if (label === undefined || (label.confidence < input.localMinConfidence && !allowLow)) {
      return "ask_llm";
    }
  }
  return "use_local";
};
