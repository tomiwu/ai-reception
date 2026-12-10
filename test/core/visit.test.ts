import { describe, expect, it } from "vitest";
import {
  type Command,
  nextWakeUp,
  resumeOpenVisit,
  step,
  type VisitInput,
  type VisitSettings,
  type VisitState,
  visitLogEvents,
} from "../../src/core/visit.ts";

// The defaults of issue 118.
const issueSettings: VisitSettings = {
  waitMs: 10_000,
  visitGoneMs: 180_000,
  reopenCooldownMs: 120_000,
  reminderMs: 60_000,
  maxReminders: 5,
};

// A short gone time for the older table tests.
const settings: VisitSettings = { ...issueSettings, visitGoneMs: 15_000 };

const firstAlert = (at: number): VisitInput => ({ _tag: "FirstAlertSent", at });

const waitingDefaults = {
  firstAlertSent: true,
  firstAlertAt: 10_000,
  lastGuestSeenAt: 10_000,
  cameraStale: false,
  reminderNotBefore: undefined,
} as const;

const idle: VisitState = { _tag: "Idle" };

const occ = (guest: boolean, at: number, staff = false): VisitInput => ({
  _tag: "Occupancy",
  guest,
  staff,
  at,
});

const tick = (now: number): VisitInput => ({ _tag: "Tick", now });

const ack = (visitId: string, by: string): VisitInput => ({
  _tag: "Acknowledge",
  visitId,
  by,
});

const dismiss = (visitId: string, by: string): VisitInput => ({
  _tag: "Dismiss",
  visitId,
  by,
});

const applyInput = (state: VisitState, input: VisitInput) => step(settings, state, input);

const runAll = (start: VisitState, inputs: ReadonlyArray<VisitInput>) =>
  inputs.reduce<{ state: VisitState; commands: ReadonlyArray<Command> }>(
    (acc, input) => {
      const result = applyInput(acc.state, input);
      return { state: result.state, commands: [...acc.commands, ...result.commands] };
    },
    { state: start, commands: [] },
  );

describe("visit step", () => {
  it("stays idle when the guest zone is empty", () => {
    const { state, commands } = applyInput(idle, occ(false, 0));
    expect(state).toEqual({ _tag: "Idle" });
    expect(commands).toEqual([]);
  });

  it("tracks presence before the wait threshold", () => {
    const { state, commands } = applyInput(idle, occ(true, 0));
    expect(state).toEqual({ _tag: "Present", waitingSince: 0 });
    expect(commands).toEqual([]);
    expect(nextWakeUp(settings, state)).toBe(10_000);
  });

  it("sends one wait message after WAIT_SECONDS", () => {
    const present: VisitState = { _tag: "Present", waitingSince: 0 };
    const { state, commands } = applyInput(present, tick(10_000));
    expect(commands).toEqual([
      {
        _tag: "SendWaitMessage",
        visitId: "visit-10000",
        startedAt: 10_000,
      },
    ]);
    expect(state).toMatchObject({
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
    });
  });

  it("does not send a wait message before WAIT_SECONDS", () => {
    const present: VisitState = { _tag: "Present", waitingSince: 0 };
    const { commands } = applyInput(present, tick(9_999));
    expect(commands).toEqual([]);
  });

  it("does not start a visit when the zone is empty before WAIT_SECONDS", () => {
    let state: VisitState = idle;
    const commands: Array<string> = [];
    const run = (input: VisitInput) => {
      const result = step(settings, state, input);
      state = result.state;
      for (const command of result.commands) {
        commands.push(command._tag);
      }
    };
    run(occ(true, 0));
    run(tick(9_999));
    run(occ(false, 9_999));
    run(tick(60_000));
    expect(state).toEqual({ _tag: "Idle" });
    expect(commands).toEqual([]);
  });

  it("enters leaving when the guest zone becomes empty", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = applyInput(waiting, occ(false, 100_000));
    expect(commands).toEqual([]);
    // The gone time counts from the change to empty, not from the last occupied change.
    expect(state).toEqual({
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    });
    expect(nextWakeUp(settings, state)).toBe(115_000);
  });

  it("ends the visit after EMPTY_SECONDS and edits the message", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    };
    const { state, commands } = applyInput(leaving, tick(115_000));
    expect(commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "guest_left",
        atMillis: 115_000,
        waitedSeconds: 105,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(state).toEqual({ _tag: "Idle" });
  });

  it("closes the visit when staff arrives during a wait", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = applyInput(waiting, occ(true, 55_000, true));
    expect(commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "staff_came",
        atMillis: 55_000,
        waitedSeconds: 45,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(state).toEqual({ _tag: "AwaitingStaffLeave" });
  });

  it("continues the same visit when occupied again within EMPTY_SECONDS", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 1,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    };
    const { state, commands } = applyInput(leaving, occ(true, 110_000));
    expect(commands).toEqual([]);
    expect(state).toMatchObject({
      _tag: "Waiting",
      visitId: "visit-10000",
      lastGuestSeenAt: 110_000,
      remindersSent: 1,
    });
  });

  it("sends reminders on the schedule until acknowledged", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const first = applyInput(waiting, tick(70_000));
    expect(first.commands).toEqual([
      {
        _tag: "SendReminder",
        visitId: "visit-10000",
        n: 1,
        waitedSeconds: 60_000,
      },
    ]);
    const second = applyInput(first.state, tick(130_000));
    expect(second.commands).toEqual([
      {
        _tag: "SendReminder",
        visitId: "visit-10000",
        n: 2,
        waitedSeconds: 120_000,
      },
    ]);
  });

  it("stops reminders at MAX_REMINDERS", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 5,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { commands } = applyInput(waiting, tick(1_000_000));
    expect(commands).toEqual([]);
  });

  it("edits the message on acknowledge and stops reminders", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 1,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = applyInput(waiting, ack("visit-10000", "staff-a"));
    expect(commands).toEqual([
      {
        _tag: "EditMessage",
        visitId: "visit-10000",
        kind: "coming",
        by: "staff-a",
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(state).toEqual({ _tag: "Idle" });
    const afterAck = applyInput(state, tick(500_000));
    expect(afterAck.commands).toEqual([]);
  });

  it("stops reminders on false_alarm dismiss and edits the alert", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 1,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = applyInput(waiting, {
      _tag: "Dismiss",
      visitId: "visit-10000",
      by: "owner",
      reason: "false_alarm",
    });
    expect(commands).toEqual([
      { _tag: "EditMessage", visitId: "visit-10000", kind: "false_alarm" },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(state).toEqual({ _tag: "Idle" });
  });

  it("sends no staff_came after I am coming when staff arrives", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const afterAck = applyInput(waiting, ack("visit-10000", "staff-a")).state;
    const { state, commands } = applyInput(afterAck, occ(true, 20_000, true));
    expect(commands).toEqual([]);
    expect(state._tag).toBe("Present");
  });

  it("sends no staff_came after false_alarm when staff arrives", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const afterDismiss = applyInput(waiting, {
      _tag: "Dismiss",
      visitId: "visit-10000",
      by: "owner",
      reason: "false_alarm",
    }).state;
    const { state, commands } = applyInput(afterDismiss, occ(true, 20_000, true));
    expect(commands).toEqual([]);
    expect(state._tag).toBe("Present");
  });

  it("stops reminders on dismiss without a coming edit", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 1,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = applyInput(waiting, dismiss("visit-10000", "staff-a"));
    expect(commands).toEqual([]);
    expect(state).toMatchObject({ acknowledged: true });
  });

  it("flicker within EMPTY_SECONDS yields one wait message for the visit", () => {
    let state: VisitState = idle;
    let waitMessages = 0;
    const run = (input: VisitInput) => {
      const result = step(settings, state, input);
      state = result.state;
      for (const cmd of result.commands) {
        if (cmd._tag === "SendWaitMessage") {
          waitMessages += 1;
        }
      }
    };
    run(occ(true, 0));
    run(tick(10_000));
    run(firstAlert(10_000));
    run(occ(false, 20_000));
    run(occ(true, 25_000));
    run(occ(false, 200_000));
    run(tick(215_000));
    expect(waitMessages).toBe(1);
  });

  it("still person for ten minutes yields one wait message", () => {
    let state: VisitState = idle;
    let waitMessages = 0;
    let reminders = 0;
    const run = (input: VisitInput) => {
      const result = step(settings, state, input);
      state = result.state;
      for (const cmd of result.commands) {
        if (cmd._tag === "SendWaitMessage") {
          waitMessages += 1;
        }
        if (cmd._tag === "SendReminder") {
          reminders += 1;
        }
      }
    };
    run(occ(true, 0));
    run(tick(10_000));
    run(firstAlert(10_000));
    for (let t = 70_000; t <= 600_000; t += 60_000) {
      run(tick(t));
    }
    expect(waitMessages).toBe(1);
    expect(reminders).toBe(settings.maxReminders);
    expect(state._tag).toBe("Waiting");
  });

  it("sends a due reminder from an occupancy sample while waiting", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { commands } = applyInput(waiting, occ(true, 70_000));
    expect(commands).toEqual([
      {
        _tag: "SendReminder",
        visitId: "visit-10000",
        n: 1,
        waitedSeconds: 60_000,
      },
    ]);
  });

  it("notifies once when the camera is stale during a wait", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const first = applyInput(waiting, { _tag: "CameraStale", at: 50_000 });
    expect(first.commands).toEqual([
      { _tag: "EditMessage", visitId: "visit-10000", kind: "camera_unavailable" },
    ]);
    expect(first.state).toMatchObject({ cameraStale: true });
    const second = applyInput(first.state, { _tag: "CameraStale", at: 55_000 });
    expect(second.commands).toEqual([]);
    const due = applyInput(second.state, tick(70_000));
    expect(due.commands).toEqual([]);
  });

  it("does not catch up a reminder after the camera recovers", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const stale = applyInput(waiting, { _tag: "CameraStale", at: 50_000 });
    const ok = applyInput(stale.state, { _tag: "CameraOk", at: 80_000 });
    expect(ok.state).toMatchObject({ cameraStale: false, reminderNotBefore: 140_000 });
    const early = applyInput(ok.state, tick(100_000));
    expect(early.commands).toEqual([]);
    const first = applyInput(ok.state, tick(140_000));
    expect(first.commands).toEqual([
      {
        _tag: "SendReminder",
        visitId: "visit-10000",
        n: 1,
        waitedSeconds: 130_000,
      },
    ]);
    const sameTime = applyInput(first.state, tick(140_000));
    expect(sameTime.commands).toEqual([]);
    expect(applyInput(sameTime.state, tick(199_999)).commands).toEqual([]);
    const second = applyInput(sameTime.state, tick(200_000));
    expect(second.commands).toEqual([
      {
        _tag: "SendReminder",
        visitId: "visit-10000",
        n: 2,
        waitedSeconds: 190_000,
      },
    ]);
  });

  it("does not burst reminders that were missed during a long camera gap", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const stale = applyInput(waiting, { _tag: "CameraStale", at: 20_000 });
    const ok = applyInput(stale.state, { _tag: "CameraOk", at: 200_000 });
    expect(ok.commands).toEqual([]);
    expect(ok.state).toMatchObject({ reminderNotBefore: 260_000 });
    const first = applyInput(ok.state, tick(260_000));
    expect(first.commands.map((command) => command._tag)).toEqual(["SendReminder"]);
    const burst = applyInput(first.state, tick(260_000));
    expect(burst.commands).toEqual([]);
    expect(applyInput(burst.state, tick(319_999)).commands).toEqual([]);
    expect(applyInput(burst.state, tick(320_000)).commands.map((c) => c._tag)).toEqual([
      "SendReminder",
    ]);
  });

  it("keeps reminders paused when the guest returns during a camera gap", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const stale = applyInput(waiting, { _tag: "CameraStale", at: 40_000 });
    const leaving = applyInput(stale.state, occ(false, 50_000));
    expect(leaving.commands).toEqual([]);
    expect(leaving.state).toMatchObject({ _tag: "Leaving", cameraStale: true });
    const back = applyInput(leaving.state, occ(true, 55_000));
    expect(back.commands).toEqual([]);
    expect(back.state).toMatchObject({ _tag: "Waiting", cameraStale: true });
    expect(applyInput(back.state, tick(70_000)).commands).toEqual([]);
    expect(applyInput(back.state, { _tag: "CameraStale", at: 71_000 }).commands).toEqual([]);
  });

  it("notifies again only after the camera recovers and fails again", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const stale = applyInput(waiting, { _tag: "CameraStale", at: 40_000 });
    const ok = applyInput(stale.state, { _tag: "CameraOk", at: 50_000 });
    const during = applyInput(ok.state, tick(70_000));
    expect(during.commands.map((command) => command._tag)).toEqual(["SendReminder"]);
    const again = applyInput(during.state, { _tag: "CameraStale", at: 90_000 });
    expect(again.commands).toEqual([
      { _tag: "EditMessage", visitId: "visit-10000", kind: "camera_unavailable" },
    ]);
    expect(applyInput(again.state, tick(130_000)).commands).toEqual([]);
  });

  it("ends the visit after the camera recovers when the guest zone is empty", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = runAll(waiting, [
      { _tag: "CameraStale", at: 40_000 },
      { _tag: "CameraOk", at: 50_000 },
      occ(false, 60_000),
      tick(70_000),
      tick(75_000),
    ]);
    expect(commands.filter((command) => command._tag === "SendReminder")).toEqual([]);
    expect(
      commands.some(
        (command) => command._tag === "SendEventReply" && command.kind === "guest_left",
      ),
    ).toBe(true);
    expect(state).toEqual({ _tag: "Idle" });
  });

  it("notifies once when the camera goes stale while the guest is leaving", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    };
    const stale = applyInput(leaving, { _tag: "CameraStale", at: 105_000 });
    expect(stale.commands).toEqual([
      { _tag: "EditMessage", visitId: "visit-10000", kind: "camera_unavailable" },
    ]);
    expect(applyInput(stale.state, { _tag: "CameraStale", at: 106_000 }).commands).toEqual([]);
    expect(nextWakeUp(settings, stale.state)).toBe(115_000);
    const ended = applyInput(stale.state, tick(115_000));
    expect(ended.commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "guest_left",
        atMillis: 115_000,
        waitedSeconds: 105,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
  });

  it("does not send a reminder after the guest zone becomes empty", () => {
    let state: VisitState = idle;
    const commands: Array<Command> = [];
    const run = (input: VisitInput) => {
      const result = step(settings, state, input);
      state = result.state;
      commands.push(...result.commands);
    };
    run(occ(true, 0));
    run(tick(10_000));
    run(firstAlert(10_000));
    run(occ(false, 60_000));
    run(tick(70_000));
    run(tick(75_000));
    expect(commands.filter((c) => c._tag === "SendReminder")).toEqual([]);
    expect(commands.some((c) => c._tag === "SendEventReply" && c.kind === "guest_left")).toBe(true);
  });

  it("starts a second visit after the first visit ends", () => {
    let state: VisitState = idle;
    let waitMessages = 0;
    const run = (input: VisitInput) => {
      const result = step(settings, state, input);
      state = result.state;
      for (const cmd of result.commands) {
        if (cmd._tag === "SendWaitMessage") {
          waitMessages += 1;
        }
      }
    };
    run(occ(true, 0));
    run(tick(10_000));
    run(occ(false, 20_000));
    run(tick(35_000));
    run(occ(true, 40_000));
    run(tick(50_000));
    expect(waitMessages).toBe(2);
    expect(state).toMatchObject({ _tag: "Waiting", visitId: "visit-50000" });
  });
});

describe("visit command helpers", () => {
  it("has no wake time in idle", () => {
    expect(nextWakeUp(settings, idle)).toBeUndefined();
  });

  it("wakes only to refresh the guest seen time after acknowledge", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: true,
      ...waitingDefaults,
    };
    // A third of the gone time (15 s) after the guest was last seen at 10 s.
    expect(nextWakeUp(settings, waiting)).toBe(15_000);
    const refreshed = applyInput(waiting, tick(15_000));
    expect(refreshed.commands).toEqual([]);
    expect(refreshed.state).toMatchObject({ lastGuestSeenAt: 15_000 });
  });

  it("wakes only for visit end when leaving and acknowledged", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: true,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    };
    expect(nextWakeUp(settings, leaving)).toBe(115_000);
  });
});

describe("visit acknowledge guards", () => {
  it("ignores acknowledge when idle", () => {
    const { commands } = applyInput(idle, ack("visit-10000", "staff-a"));
    expect(commands).toEqual([]);
  });

  it("ignores acknowledge with a wrong visit id", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { commands } = applyInput(waiting, ack("visit-other", "staff-a"));
    expect(commands).toEqual([]);
  });

  it("acknowledges a visit that is leaving and then ends it", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    };
    const acked = applyInput(leaving, ack("visit-10000", "staff-a"));
    expect(acked.commands).toEqual([
      {
        _tag: "EditMessage",
        visitId: "visit-10000",
        kind: "coming",
        by: "staff-a",
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(acked.state).toEqual({ _tag: "Idle" });
    const during = applyInput(acked.state, tick(110_000));
    expect(during.commands).toEqual([]);
    const ended = applyInput(during.state, tick(115_000));
    expect(ended.commands).toEqual([]);
    expect(ended.state).toEqual({ _tag: "Idle" });
  });

  it("ignores a second acknowledge", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: true,
      ...waitingDefaults,
    };
    const { commands } = applyInput(waiting, ack("visit-10000", "staff-a"));
    expect(commands).toEqual([]);
  });

  it("stops reminders and edits the message when staff arrives during a wait", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 1,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { state, commands } = runAll(waiting, [
      occ(true, 55_000, true),
      occ(true, 56_000, true),
      tick(500_000),
    ]);
    expect(commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "staff_came",
        atMillis: 55_000,
        waitedSeconds: 45,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(state).toEqual({ _tag: "AwaitingStaffLeave" });
  });

  it("does not send a due reminder when staff arrives at the same time", () => {
    const waiting: VisitState = {
      _tag: "Waiting",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
    };
    const { commands } = applyInput(waiting, occ(true, 70_000, true));
    expect(commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "staff_came",
        atMillis: 70_000,
        waitedSeconds: 60,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
  });

  it("serves a guest who comes back to the desk while staff is there", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 50_000,
    };
    const { state, commands } = runAll(leaving, [occ(true, 55_000, true), tick(500_000)]);
    expect(commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "staff_came",
        atMillis: 55_000,
        waitedSeconds: 45,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(state).toEqual({ _tag: "AwaitingStaffLeave" });
  });

  it("does not send a wait message when the guest arrives while staff is serving", () => {
    const { state, commands } = runAll(idle, [
      occ(true, 0, true),
      tick(10_000),
      occ(true, 20_000, true),
      tick(70_000),
    ]);
    expect(commands).toEqual([]);
    expect(state).toEqual({ _tag: "Present", waitingSince: undefined });
    expect(nextWakeUp(settings, state)).toBeUndefined();
  });

  it("opens a new visit only after the guest stays for the gone time when staff left", () => {
    const { commands } = runAll(idle, [
      occ(true, 0),
      tick(10_000),
      occ(true, 20_000, true),
      occ(true, 30_000),
      tick(44_999),
      tick(45_000),
    ]);
    expect(commands.filter((c) => c._tag === "SendWaitMessage")).toEqual([
      { _tag: "SendWaitMessage", visitId: "visit-10000", startedAt: 10_000 },
      { _tag: "SendWaitMessage", visitId: "visit-45000", startedAt: 45_000 },
    ]);
  });

  it("keeps leaving state when empty occupancy repeats", () => {
    const leaving: VisitState = {
      _tag: "Leaving",
      visitId: "visit-10000",
      startedAt: 10_000,
      remindersSent: 0,
      acknowledged: false,
      ...waitingDefaults,
      lastGuestSeenAt: 100_000,
    };
    const { state, commands } = applyInput(leaving, occ(false, 105_000));
    expect(commands).toEqual([]);
    expect(state).toEqual(leaving);
  });
});

describe("issue 118: one visit for each waiting guest", () => {
  const run = (inputs: ReadonlyArray<VisitInput>, start: VisitState = idle) =>
    inputs.reduce<{ state: VisitState; commands: ReadonlyArray<Command> }>(
      (acc, input) => {
        const result = step(issueSettings, acc.state, input);
        return { state: result.state, commands: [...acc.commands, ...result.commands] };
      },
      { state: start, commands: [] },
    );

  const ticks = (from: number, to: number): ReadonlyArray<VisitInput> =>
    Array.from({ length: Math.floor((to - from) / 10_000) + 1 }, (_, i) => tick(from + i * 10_000));

  const ofTag = <T extends Command["_tag"]>(commands: ReadonlyArray<Command>, tag: T) =>
    commands.filter((c): c is Extract<Command, { readonly _tag: T }> => c._tag === tag);

  const replies = (commands: ReadonlyArray<Command>) =>
    ofTag(commands, "SendEventReply").map((c) => c.kind);

  // The guest arrives at 0. The first alert goes out at 10 s.
  const alerted: ReadonlyArray<VisitInput> = [occ(true, 0), tick(10_000), firstAlert(10_000)];

  it("keeps one visit, one first alert and the reminders across a 30 s gap", () => {
    const { state, commands } = run([
      ...alerted,
      occ(false, 20_000),
      tick(50_000),
      occ(true, 50_000),
      ...ticks(60_000, 130_000),
    ]);
    expect(ofTag(commands, "SendWaitMessage")).toHaveLength(1);
    expect(ofTag(commands, "SendReminder").map((c) => [c.visitId, c.n])).toEqual([
      ["visit-10000", 1],
      ["visit-10000", 2],
    ]);
    expect(ofTag(commands, "EndVisit")).toEqual([]);
    expect(state).toMatchObject({ _tag: "Waiting", visitId: "visit-10000" });
  });

  it("keeps the visit after a short gap when the guest waited longer than the gone time", () => {
    const { commands } = run([
      ...alerted,
      ...ticks(20_000, 400_000),
      occ(false, 400_000),
      ...ticks(410_000, 430_000),
      occ(true, 430_000),
      ...ticks(440_000, 600_000),
    ]);
    expect(ofTag(commands, "SendWaitMessage")).toHaveLength(1);
    expect(ofTag(commands, "EndVisit")).toEqual([]);
    expect(replies(commands)).toEqual([]);
  });

  it("replays the 10 Dec gaps (42 s, 60 s, 30 s) with one first alert, not 4", () => {
    const inputs: Array<VisitInput> = [...alerted];
    let t = 10_000;
    for (const gapMs of [42_000, 60_000, 30_000]) {
      inputs.push(...ticks(t + 10_000, t + 120_000), occ(false, t + 120_000));
      t += 120_000 + gapMs;
      inputs.push(...ticks(t - gapMs + 10_000, t), occ(true, t));
    }
    inputs.push(...ticks(t + 10_000, t + 120_000));
    const { state, commands } = run(inputs);
    expect(ofTag(commands, "SendWaitMessage")).toHaveLength(1);
    expect(ofTag(commands, "EndVisit")).toEqual([]);
    expect(ofTag(commands, "SendReminder")).toHaveLength(issueSettings.maxReminders);
    expect(state).toMatchObject({ _tag: "Waiting", visitId: "visit-10000" });
  });

  it("closes as gone with one Guest left after 180 s, then a new guest gets a new visit", () => {
    const gone = run([...alerted, occ(false, 20_000), tick(199_999)]);
    expect(replies(gone.commands)).toEqual([]);
    const closed = run([tick(200_000), tick(260_000)], gone.state);
    expect(closed.commands).toEqual([
      {
        _tag: "SendEventReply",
        visitId: "visit-10000",
        kind: "guest_left",
        atMillis: 200_000,
        waitedSeconds: 190,
      },
      { _tag: "EndVisit", visitId: "visit-10000" },
    ]);
    expect(closed.state).toEqual(idle);
    const next = run([occ(true, 300_000), tick(310_000)], closed.state);
    expect(ofTag(next.commands, "SendWaitMessage")).toEqual([
      { _tag: "SendWaitMessage", visitId: "visit-310000", startedAt: 310_000 },
    ]);
  });

  it("sends no message for a gap when Gemini blocked the first alert, and keeps the visit id", () => {
    const blocked: ReadonlyArray<VisitInput> = [occ(true, 0), tick(10_000)];
    const { state, commands } = run([
      ...blocked,
      occ(false, 20_000),
      tick(50_000),
      occ(true, 50_000),
      ...ticks(60_000, 200_000),
    ]);
    expect(commands).toEqual([
      { _tag: "SendWaitMessage", visitId: "visit-10000", startedAt: 10_000 },
    ]);
    expect(state).toMatchObject({ _tag: "Waiting", visitId: "visit-10000" });
    const gone = run([occ(false, 210_000), tick(390_000)], state);
    expect(gone.commands).toEqual([{ _tag: "EndVisit", visitId: "visit-10000" }]);
  });

  it("keeps the gap when the first alert goes out during the gap, and closes as gone", () => {
    const { state, commands } = run([
      occ(true, 0),
      tick(10_000),
      occ(false, 20_000),
      firstAlert(130_000),
      tick(200_000),
    ]);
    expect(replies(commands)).toEqual(["guest_left"]);
    expect(state).toEqual(idle);
  });

  it("sends Staff came once with EndVisit, and no Guest left later", () => {
    const { state, commands } = run([
      ...alerted,
      occ(true, 40_000, true),
      occ(true, 45_000, true),
      occ(false, 50_000, true),
      tick(600_000),
    ]);
    expect(replies(commands)).toEqual(["staff_came"]);
    expect(ofTag(commands, "EndVisit")).toEqual([{ _tag: "EndVisit", visitId: "visit-10000" }]);
    expect(state).toEqual({ _tag: "AwaitingStaffLeave" });
  });

  // Staff serves at 20 s and leaves at 30 s. The cooldown lasts until 150 s.
  const served: ReadonlyArray<VisitInput> = [...alerted, occ(true, 20_000, true)];

  it("sends no alert for a guest 60 s after staff left, until the guest stayed 180 s", () => {
    const early = run([
      ...served,
      occ(false, 30_000),
      occ(true, 90_000),
      ...ticks(100_000, 260_000),
    ]);
    expect(ofTag(early.commands, "SendWaitMessage")).toHaveLength(1);
    const stayed = run([tick(270_000)], early.state);
    expect(ofTag(stayed.commands, "SendWaitMessage")).toEqual([
      { _tag: "SendWaitMessage", visitId: "visit-270000", startedAt: 270_000 },
    ]);
  });

  it("counts the 180 s again after a break of the guest zone in the cooldown", () => {
    const { state, commands } = run([
      ...served,
      occ(false, 30_000),
      occ(true, 60_000),
      occ(false, 100_000),
      occ(true, 105_000),
      ...ticks(110_000, 280_000),
    ]);
    expect(ofTag(commands, "SendWaitMessage")).toHaveLength(1);
    expect(ofTag(run([tick(285_000)], state).commands, "SendWaitMessage")).toHaveLength(1);
  });

  it("uses the normal wait rule for a guest 130 s after staff left", () => {
    const { commands } = run([...served, occ(false, 30_000), tick(150_000), occ(true, 160_000)]);
    expect(ofTag(commands, "SendWaitMessage")).toHaveLength(1);
    const next = run([
      ...served,
      occ(false, 30_000),
      tick(150_000),
      occ(true, 160_000),
      tick(170_000),
    ]);
    expect(ofTag(next.commands, "SendWaitMessage").at(-1)).toEqual({
      _tag: "SendWaitMessage",
      visitId: "visit-170000",
      startedAt: 170_000,
    });
  });

  it("starts the cooldown only when the staff zone is empty", () => {
    const { state } = run([...served, occ(false, 30_000, true), tick(600_000)]);
    expect(state).toEqual({ _tag: "AwaitingStaffLeave" });
  });

  it("does not start a visit after a staff flicker in the cooldown", () => {
    const { commands } = run([
      ...served,
      occ(false, 30_000),
      occ(false, 60_000, true),
      occ(false, 200_000),
      occ(true, 210_000),
      ...ticks(220_000, 380_000),
    ]);
    expect(ofTag(commands, "SendWaitMessage")).toHaveLength(1);
  });

  it("resumes a saved visit with no new first alert when the guest is still there", () => {
    const saved = resumeOpenVisit({
      visitId: "visit-10000",
      startedAt: 10_000,
      lastGuestSeenAt: 100_000,
      remindersSent: 1,
      acknowledged: false,
      firstAlertSent: true,
      firstAlertAt: 10_000,
      cameraStale: false,
      reminderNotBefore: undefined,
    });
    const { state, commands } = run([occ(true, 150_000), ...ticks(160_000, 400_000)], saved);
    expect(ofTag(commands, "SendWaitMessage")).toEqual([]);
    expect(ofTag(commands, "SendReminder")[0]).toMatchObject({ visitId: "visit-10000", n: 2 });
    expect(state).toMatchObject({ _tag: "Waiting", visitId: "visit-10000" });
  });

  it("sends one Guest left for a saved visit older than the gone time", () => {
    const saved = resumeOpenVisit({
      visitId: "visit-10000",
      startedAt: 10_000,
      lastGuestSeenAt: 100_000,
      remindersSent: 1,
      acknowledged: false,
      firstAlertSent: true,
      firstAlertAt: 10_000,
      cameraStale: false,
      reminderNotBefore: undefined,
    });
    expect(nextWakeUp(issueSettings, saved)).toBe(280_000);
    const { commands } = run([tick(900_000), tick(901_000)], saved);
    expect(replies(commands)).toEqual(["guest_left"]);
  });

  it("sends at most 1 reminder for a 150 s gap, then continues on the normal step", () => {
    const { commands } = run([
      ...alerted,
      ...ticks(20_000, 80_000),
      occ(false, 80_000),
      ...ticks(90_000, 230_000),
      occ(true, 230_000),
      ...ticks(240_000, 420_000),
    ]);
    const sentAt = (n: number) => {
      const reminder = ofTag(commands, "SendReminder").find((c) => c.n === n);
      return reminder === undefined ? undefined : reminder.waitedSeconds + 10_000;
    };
    expect(sentAt(1)).toBe(70_000);
    expect(sentAt(2)).toBe(290_000);
    expect(sentAt(3)).toBe(350_000);
    expect(sentAt(4)).toBe(410_000);
  });
});

describe("visit log events", () => {
  const events = (before: VisitState, input: VisitInput) =>
    visitLogEvents(before, input, step(issueSettings, before, input)).map((e) => e.event);

  const waiting: VisitState = {
    _tag: "Waiting",
    visitId: "visit-10000",
    startedAt: 10_000,
    remindersSent: 0,
    acknowledged: false,
    ...waitingDefaults,
  };

  it("names each visit event of a step", () => {
    expect(events({ _tag: "Present", waitingSince: 0 }, tick(10_000))).toEqual(["visit_opened"]);
    expect(events({ ...waiting, firstAlertSent: false }, firstAlert(10_000))).toEqual([
      "visit_first_alert",
    ]);
    expect(events(waiting, tick(70_000))).toEqual(["visit_reminder"]);
    expect(events(waiting, occ(false, 20_000))).toEqual(["visit_gap_started"]);
    expect(events({ ...waiting, _tag: "Leaving" }, occ(true, 20_000))).toEqual(["visit_gap_ended"]);
    expect(events(waiting, occ(true, 20_000, true))).toEqual(["visit_staff_came", "visit_closed"]);
    expect(events({ ...waiting, _tag: "Leaving" }, tick(200_000))).toEqual([
      "visit_guest_left",
      "visit_closed",
    ]);
  });

  it("gives the close reason", () => {
    const reason = (input: VisitInput) =>
      visitLogEvents(waiting, input, step(issueSettings, waiting, input)).at(-1)?.reason;
    expect(reason(occ(true, 20_000, true))).toBe("staff_came");
    expect(reason(ack("visit-10000", "Anna"))).toBe("coming");
    expect(
      reason({ _tag: "Dismiss", visitId: "visit-10000", by: "Anna", reason: "false_alarm" }),
    ).toBe("false_alarm");
  });
});
