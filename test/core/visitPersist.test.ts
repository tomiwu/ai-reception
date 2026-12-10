import { describe, expect, it } from "vitest";
import { resumeOpenVisit, type VisitState } from "../../src/core/visit.ts";
import { parseVisitStateFile, visitStateFileText } from "../../src/core/visitPersist.ts";

const openFields = {
  visitId: "visit-10000",
  startedAt: 10_000,
  lastGuestSeenAt: 50_000,
  remindersSent: 2,
  acknowledged: false,
  firstAlertSent: true,
  firstAlertAt: 10_000,
  cameraStale: false,
  reminderNotBefore: undefined,
} as const;

describe("visit state file", () => {
  it("resumes a waiting visit in Leaving with its fields and Telegram message", () => {
    const text = visitStateFileText({ _tag: "Waiting", ...openFields }, [
      { messageId: 9001, hasPhoto: true },
    ]);
    expect(parseVisitStateFile(text)).toEqual({
      state: resumeOpenVisit(openFields),
      telegramMessages: [{ messageId: 9001, hasPhoto: true }],
    });
  });

  it("does not resume a stale camera flag, because the camera signal starts again", () => {
    const text = visitStateFileText({ _tag: "Waiting", ...openFields, cameraStale: true }, []);
    expect(parseVisitStateFile(text)?.state).toEqual(resumeOpenVisit(openFields));
  });

  it.each<VisitState>([
    { _tag: "Idle" },
    { _tag: "AwaitingStaffLeave" },
    { _tag: "Cooldown", until: 130_000, guestSince: 40_000 },
    { _tag: "Cooldown", until: 130_000, guestSince: undefined },
    { _tag: "Present", waitingSince: 4_000 },
  ])("round-trips the state $_tag", (state) => {
    expect(parseVisitStateFile(visitStateFileText(state, []))).toEqual({
      state,
      telegramMessages: [],
    });
  });

  it.each([
    ["not JSON", "{"],
    ["an unknown state", '{"stateTag":"open"}'],
    ["a cooldown with no end time", '{"stateTag":"cooldown"}'],
    ["an open visit with no id", '{"stateTag":"waiting","startedAt":1,"lastGuestSeenAt":1}'],
    [
      "an open visit with no start",
      '{"stateTag":"leaving","visitId":"visit-1","lastGuestSeenAt":1}',
    ],
  ])("rejects %s", (_name, text) => {
    expect(parseVisitStateFile(text)).toBeUndefined();
  });
});
