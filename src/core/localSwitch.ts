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

const guestOccupied = (labels: ReadonlyArray<LocalZoneLabelView>): boolean => {
  const guest = labels.find((label) => label.zone === "guest");
  return guest !== undefined && guest.persons > 0;
};

const skipEmptyWithoutGuest = (
  personFilter: PersonFilterResult | undefined,
  labels: ReadonlyArray<LocalZoneLabelView>,
): boolean => personFilter?.decision === "skip_empty" && !guestOccupied(labels);

export const decideLocalSwitch = (input: LocalSwitchInput): LocalSwitchDecision => {
  if (input.local === undefined) {
    return "ask_llm";
  }
  for (const zone of input.zones) {
    const label = input.local.find((item) => item.zone === zone);
    if (label === undefined) {
      return "ask_llm";
    }
    if (label.confidence < input.localMinConfidence) {
      if (label.zone === "guest" && label.persons > 0) {
        return "ask_llm";
      }
      if (skipEmptyWithoutGuest(input.personFilter, input.local)) {
        continue;
      }
      return "ask_llm";
    }
  }
  return "use_local";
};
