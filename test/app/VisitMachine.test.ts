import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Layer, Option, Queue, Ref, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { cameraStatusStream } from "../../src/app/cameraStatus.ts";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import {
  commandStream,
  type VisitMachineOptions,
  runVisitMachine,
} from "../../src/app/VisitMachine.ts";
import { VisitStateStoreMemory } from "../../src/app/VisitStateStore.ts";
import { visitGateTestLayer } from "../helpers/visitTestLayers.ts";
import type { Command, Occupancy, VisitInput, VisitSettings } from "../../src/core/visit.ts";
import type { FrameStreamStatus } from "../../src/frames/frameStream.ts";
import type { ZoneLabel } from "../../src/label/Labeler.ts";

const settings: VisitSettings = {
  waitMs: 10_000,
  visitGoneMs: 15_000,
  reopenCooldownMs: 120_000,
  reminderMs: 60_000,
  maxReminders: 5,
};

const machineLayers = Layer.mergeAll(VisitStateStoreMemory, visitGateTestLayer);

const firstAlertInput = (at: number): Stream.Stream<VisitInput> =>
  Stream.fromEffect(
    Effect.sleep(Duration.millis(at + 1)).pipe(Effect.as({ _tag: "FirstAlertSent", at })),
  );

const collectCommands = (queue: Queue.Queue<Command>, count: number) =>
  commandStream(queue).pipe(Stream.take(count), Stream.runCollect);

const occ = (guest: boolean, at: number, staff = false): Occupancy => ({ guest, staff, at });

const later = (delayMs: number, occupancy: Occupancy) =>
  Stream.fromEffect(Effect.sleep(Duration.millis(delayMs)).pipe(Effect.as(occupancy)));

const machineOpts = (
  occupancy: Stream.Stream<Occupancy>,
  options: { readonly confirmAlert?: boolean } = {},
): VisitMachineOptions => ({
  settings,
  occupancy,
  acknowledges: Stream.empty,
  dismisses: Stream.empty,
  camera: Stream.never,
  extraInputs: options.confirmAlert === true ? firstAlertInput(10_000) : Stream.never,
});

const runMachine = (options: ReturnType<typeof machineOpts>, commandQueue: Queue.Queue<Command>) =>
  runVisitMachine(options, commandQueue).pipe(Effect.provide(machineLayers));
describe("VisitMachine", () => {
  it.effect(
    "sends a wait message after WAIT_SECONDS from occupancy",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0), occ(true, 0)]);

        const machine = yield* Effect.forkDetach(runMachine(machineOpts(occupancy), commandQueue));

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        const commands = yield* collectCommands(commandQueue, 1);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(commands, [
          {
            _tag: "SendWaitMessage",
            visitId: "visit-10000",
            startedAt: 10_000,
          },
        ]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "sends the first reminder after REMINDER_SECONDS",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]);

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(70_000);
        const commands = yield* collectCommands(commandQueue, 2);
        yield* Fiber.interrupt(machine);

        const reminders = commands.filter((c) => c._tag === "SendReminder");
        assert.strictEqual(reminders.length, 1);
        assert.deepStrictEqual(reminders[0], {
          _tag: "SendReminder",
          visitId: "visit-10000",
          n: 1,
          waitedSeconds: 60_000,
        });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "ends a visit when no guest was seen for the gone time",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(20_000)).pipe(Effect.map(() => occ(false, 20_000))),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(10_000);
        yield* TestClock.adjust(15_000);
        const leftEdit = yield* Queue.take(commandQueue);
        yield* Fiber.interrupt(machine);

        // The gone time counts from the empty guest zone at 20 s, not from the visit start.
        assert.deepStrictEqual(leftEdit, {
          _tag: "SendEventReply",
          visitId: "visit-10000",
          kind: "guest_left",
          atMillis: 35_000,
          waitedSeconds: 25,
        });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "applies an acknowledge input",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]);
        const acknowledges = Stream.fromEffect(
          Effect.sleep(Duration.millis(10_500)).pipe(
            Effect.map(() => ({ visitId: "visit-10000", by: "staff-b" })),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(
            { ...machineOpts(occupancy, { confirmAlert: true }), acknowledges },
            commandQueue,
          ),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(500);
        const afterAck = yield* Queue.takeAll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(afterAck, [
          {
            _tag: "EditMessage",
            visitId: "visit-10000",
            kind: "coming",
            by: "staff-b",
          },
          { _tag: "EndVisit", visitId: "visit-10000" },
        ]);

        yield* TestClock.adjust(120_000);
        const extra = yield* Queue.poll(commandQueue);
        assert.strictEqual(Option.isNone(extra), true);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "stays quiet when the guest leaves before WAIT_SECONDS",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(5_000)).pipe(Effect.map(() => occ(false, 5_000))),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(30_000);
        const pending = yield* Queue.poll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.strictEqual(Option.isNone(pending), true);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "sends one wait message and five reminders for a still guest",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]);

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(600_000);
        const commands = yield* Queue.takeAll(commandQueue);
        yield* Fiber.interrupt(machine);

        const waits = commands.filter((command) => command._tag === "SendWaitMessage");
        const reminders = commands.filter((command) => command._tag === "SendReminder");
        assert.strictEqual(waits.length, 1);
        assert.strictEqual(reminders.length, 5);
        assert.deepStrictEqual(reminders[4], {
          _tag: "SendReminder",
          visitId: "visit-10000",
          n: 5,
          waitedSeconds: 300_000,
        });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "keeps one visit when occupancy flickers inside visit gone time",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(20_000)).pipe(Effect.map(() => occ(false, 20_000))),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(5_000)).pipe(Effect.map(() => occ(true, 25_000))),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(10_000)).pipe(Effect.map(() => occ(false, 35_000))),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(50_000);
        const commands = yield* Queue.takeAll(commandQueue);
        yield* Fiber.interrupt(machine);

        const waits = commands.filter((command) => command._tag === "SendWaitMessage");
        assert.strictEqual(waits.length, 1);
        assert.deepStrictEqual(commands[commands.length - 2], {
          _tag: "SendEventReply",
          visitId: "visit-10000",
          kind: "guest_left",
          atMillis: 50_000,
          waitedSeconds: 40,
        });
        assert.deepStrictEqual(commands.at(-1), { _tag: "EndVisit", visitId: "visit-10000" });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "stops reminders and edits serving when staff arrives during a wait",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.concat(
          Stream.fromIterable([occ(true, 0)]),
          later(20_000, occ(true, 20_000, true)),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(10_000);
        const serving = yield* Queue.takeAll(commandQueue);
        yield* TestClock.adjust(120_000);
        const pending = yield* Queue.poll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(serving, [
          {
            _tag: "SendEventReply",
            visitId: "visit-10000",
            kind: "staff_came",
            atMillis: 20_000,
            waitedSeconds: 10,
          },
          { _tag: "EndVisit", visitId: "visit-10000" },
        ]);
        assert.strictEqual(Option.isNone(pending), true);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "does not send a wait message when the guest arrives while staff is serving",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0, true)]);

        const machine = yield* Effect.forkDetach(runMachine(machineOpts(occupancy), commandQueue));

        yield* Effect.yieldNow;
        yield* TestClock.adjust(120_000);
        const pending = yield* Queue.poll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.strictEqual(Option.isNone(pending), true);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "pauses reminders while the camera is stale",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]);
        const camera = Stream.fromEffect(
          Effect.sleep(Duration.millis(50_000)).pipe(
            Effect.map(() => ({ _tag: "CameraStale" as const, at: 50_000 })),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runMachine({ ...machineOpts(occupancy, { confirmAlert: true }), camera }, commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(40_000);
        const stale = yield* Queue.take(commandQueue);
        yield* TestClock.adjust(60_000);
        const pending = yield* Queue.poll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(stale, {
          _tag: "EditMessage",
          visitId: "visit-10000",
          kind: "camera_unavailable",
        });
        assert.strictEqual(Option.isNone(pending), true);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "does not send a catch-up reminder when the camera recovers",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]);
        const camera = Stream.concat(
          Stream.fromEffect(
            Effect.sleep(Duration.millis(50_000)).pipe(
              Effect.as({ _tag: "CameraStale" as const, at: 50_000 }),
            ),
          ),
          Stream.fromEffect(
            Effect.sleep(Duration.millis(30_000)).pipe(
              Effect.as({ _tag: "CameraOk" as const, at: 80_000 }),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runMachine({ ...machineOpts(occupancy, { confirmAlert: true }), camera }, commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(40_000);
        const stale = yield* Queue.take(commandQueue);
        yield* TestClock.adjust(30_000);
        const early = yield* Queue.poll(commandQueue);
        yield* TestClock.adjust(60_000);
        const reminder = yield* Queue.take(commandQueue);
        const burst = yield* Queue.poll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(stale, {
          _tag: "EditMessage",
          visitId: "visit-10000",
          kind: "camera_unavailable",
        });
        assert.strictEqual(Option.isNone(early), true);
        assert.deepStrictEqual(reminder, {
          _tag: "SendReminder",
          visitId: "visit-10000",
          n: 1,
          waitedSeconds: 130_000,
        });
        assert.strictEqual(Option.isNone(burst), true);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "pauses a visit that starts while the camera is already stale",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const status = yield* Ref.make<FrameStreamStatus>({
          status: "failing",
          lastFrameAt: 0,
          lastError: undefined,
        });
        const occupancy = Stream.fromEffect(
          Effect.sleep(Duration.millis(40_000)).pipe(Effect.as(occ(true, 40_000))),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(
            {
              ...machineOpts(occupancy, { confirmAlert: true }),
              camera: cameraStatusStream(status, 30_000),
            },
            commandQueue,
          ),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(120_000);
        const commands = yield* Queue.takeAll(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.strictEqual(
          commands.filter((command) => command._tag === "SendWaitMessage").length,
          1,
        );
        assert.strictEqual(
          commands.filter(
            (command) => command._tag === "EditMessage" && command.kind === "camera_unavailable",
          ).length,
          1,
        );
        assert.strictEqual(commands.filter((command) => command._tag === "SendReminder").length, 0);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "opens a new visit when the guest stays for the gone time after staff leaves",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([occ(true, 0)]).pipe(
          Stream.concat(later(20_000, occ(true, 20_000, true))),
          Stream.concat(later(10_000, occ(true, 30_000))),
        );

        const machine = yield* Effect.forkDetach(
          runMachine(machineOpts(occupancy, { confirmAlert: true }), commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(10_000);
        yield* Queue.takeAll(commandQueue);
        yield* TestClock.adjust(10_000);
        yield* TestClock.adjust(120_000);
        const secondWait = yield* Queue.take(commandQueue);
        yield* Fiber.interrupt(machine);

        // Staff left at 30 s. In the cooldown, the guest must stay for the gone time (15 s).
        assert.deepStrictEqual(secondWait, {
          _tag: "SendWaitMessage",
          visitId: "visit-45000",
          startedAt: 45_000,
        });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});

const label = (zone: ZoneLabel["zone"], at: number): ZoneLabel => ({
  zone,
  persons: 1,
  confidence: 0.9,
  model: "test",
  at,
});

// Zone labels go through `ReceptionStateService` into the visit machine, as in `service.ts`.
const staffArrivesDuringWait = (hasStaffZone: boolean) =>
  Effect.gen(function* () {
    const reception = yield* ReceptionStateService;
    const commandQueue = yield* Queue.bounded<Command>(16);
    const machine = yield* Effect.forkDetach(
      runMachine(machineOpts(reception.occupancy, { confirmAlert: true }), commandQueue),
    );
    yield* Effect.yieldNow;
    yield* reception.observe([label("guest", 0)]);
    yield* reception.observe([label("guest", 0)]);
    yield* TestClock.adjust(10_000);
    const wait = yield* Queue.take(commandQueue);
    yield* TestClock.adjust(10_000);
    yield* reception.observe([label("guest", 20_000), label("staff", 20_000)]);
    yield* reception.observe([label("guest", 20_000), label("staff", 20_000)]);
    yield* TestClock.adjust(50_000);
    const commands = yield* Queue.takeAll(commandQueue);
    yield* Fiber.interrupt(machine);
    return [wait, ...commands];
  }).pipe(
    Effect.provide(machineLayers),
    Effect.provide(
      Layer.fresh(
        ReceptionStateServiceLive({
          occupancy: { occupiedFrames: 2, emptyFrames: 2, minConfidence: 0.5 },
          staff: {
            minConfidence: 0.5,
          },
          hasStaffZone,
        }),
      ),
    ),
  );

const commandName = (command: Command): string =>
  command._tag === "EditMessage"
    ? command.kind
    : command._tag === "SendEventReply"
      ? command.kind
      : command._tag;

describe("VisitMachine with ReceptionStateService", () => {
  it.effect(
    "edits the message to serving when staff arrives in the staff zone",
    () =>
      Effect.gen(function* () {
        const commands = yield* staffArrivesDuringWait(true);
        assert.deepStrictEqual(commands.map(commandName), [
          "SendWaitMessage",
          "staff_came",
          "EndVisit",
        ]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "changes nothing without STAFF_ZONE: reminders continue",
    () =>
      Effect.gen(function* () {
        const commands = yield* staffArrivesDuringWait(false);
        assert.deepStrictEqual(commands.map(commandName), ["SendWaitMessage", "SendReminder"]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
