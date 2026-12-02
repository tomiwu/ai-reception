import { describe, expect, it } from "vitest";
import { decideLocalSwitch } from "../../src/core/localSwitch.ts";

const zones = ["guest", "staff"] as const;

const local = (
  guest: { persons: number; confidence: number },
  staff: { persons: number; confidence: number },
) => [
  { zone: "guest" as const, persons: guest.persons, confidence: guest.confidence },
  { zone: "staff" as const, persons: staff.persons, confidence: staff.confidence },
];

describe("decideLocalSwitch", () => {
  it.each([
    {
      name: "high confidence on all zones",
      local: local({ persons: 1, confidence: 0.9 }, { persons: 0, confidence: 0.85 }),
      filter: undefined,
      want: "use_local",
    },
    {
      name: "local error",
      local: undefined,
      filter: undefined,
      want: "ask_llm",
    },
    {
      name: "missing staff label",
      local: [{ zone: "guest" as const, persons: 0, confidence: 0.95 }],
      filter: undefined,
      want: "ask_llm",
    },
    {
      name: "low guest confidence with guest occupied",
      local: local({ persons: 1, confidence: 0.5 }, { persons: 0, confidence: 0.9 }),
      filter: undefined,
      want: "ask_llm",
    },
    {
      name: "low guest confidence and empty guest with person-filter skip",
      local: local({ persons: 0, confidence: 0.5 }, { persons: 0, confidence: 0.9 }),
      filter: { decision: "skip_empty" as const, periodicSample: false },
      want: "use_local",
    },
    {
      name: "low staff confidence with skip_empty and empty guest",
      local: local({ persons: 0, confidence: 0.95 }, { persons: 0, confidence: 0.4 }),
      filter: { decision: "skip_empty" as const, periodicSample: false },
      want: "use_local",
    },
    {
      name: "low staff confidence asks the LLM when the filter does not skip",
      local: local({ persons: 0, confidence: 0.95 }, { persons: 0, confidence: 0.4 }),
      filter: undefined,
      want: "ask_llm",
    },
    {
      name: "low confidence on an occupied guest zone with skip_empty",
      local: local({ persons: 1, confidence: 0.5 }, { persons: 0, confidence: 0.4 }),
      filter: { decision: "skip_empty" as const, periodicSample: false },
      want: "ask_llm",
    },
    {
      name: "confidence equal to the minimum",
      local: local({ persons: 1, confidence: 0.8 }, { persons: 0, confidence: 0.8 }),
      filter: undefined,
      want: "use_local",
    },
  ] as const)("returns $want when $name", ({ local: labels, filter, want }) => {
    expect(
      decideLocalSwitch({
        zones: [...zones],
        local: labels,
        localMinConfidence: 0.8,
        personFilter: filter,
      }),
    ).toBe(want);
  });
});
