import { describe, expect, it } from "vitest";
import { decodeVisitState, encodeVisitState } from "../../src/core/visitPersist.ts";
import { resumeOpenVisit } from "../../src/core/visit.ts";

describe("visit persist", () => {
  it("round-trips an open visit", () => {
    const state = resumeOpenVisit({
      visitId: "visit-10000",
      startedAt: 10_000,
      lastGuestSeenAt: 50_000,
      remindersSent: 2,
      acknowledged: false,
      firstAlertSent: true,
      firstAlertAt: 10_000,
      cameraStale: false,
      reminderNotBefore: undefined,
    });
    const encoded = encodeVisitState(state, [{ messageId: 9001, hasPhoto: true }]);
    const decoded = decodeVisitState(encoded);
    expect(decoded).toEqual(state);
  });

  it("returns idle for a bad cooldown payload", () => {
    expect(decodeVisitState({ stateTag: "cooldown" })).toBeUndefined();
  });
});
