import { describe, expect, it } from "vitest";
import { receptionStateOf, type ReceptionState } from "../../src/core/receptionState.js";

const cases: ReadonlyArray<{
  readonly guest: boolean;
  readonly staff: boolean;
  readonly state: ReceptionState;
}> = [
  { guest: false, staff: false, state: "EMPTY" },
  { guest: false, staff: true, state: "STAFF_ONLY" },
  { guest: true, staff: false, state: "GUEST_WAITING" },
  { guest: true, staff: true, state: "SERVING" },
];

describe("receptionStateOf", () => {
  it.each(cases)("maps guest=$guest staff=$staff to $state", ({ guest, staff, state }) => {
    expect(receptionStateOf({ guest, staff })).toBe(state);
  });
});
