import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Option, Queue, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { commandStream, runVisitMachine } from "../../src/app/VisitMachine.js";
import type { Command, VisitSettings } from "../../src/core/visit.js";

const settings: VisitSettings = {
  waitSeconds: 10_000,
  emptySeconds: 15_000,
  reminderSeconds: 60_000,
  maxReminders: 5,
};

const collectCommands = (queue: Queue.Queue<Command>, count: number) =>
  commandStream(queue).pipe(Stream.take(count), Stream.runCollect);

describe("VisitMachine", () => {
  it.effect(
    "sends a wait message after WAIT_SECONDS from occupancy",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([
          { guest: true, at: 0 },
          { guest: true, at: 0 },
        ]);

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges: Stream.empty }, commandQueue),
        );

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
        const occupancy = Stream.fromIterable([{ guest: true, at: 0 }]);

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges: Stream.empty }, commandQueue),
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
    "ends a visit after EMPTY_SECONDS without a new wait message",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([{ guest: true, at: 0 }]).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(20_000)).pipe(
                Effect.map(() => ({ guest: false, at: 20_000 })),
              ),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges: Stream.empty }, commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(10_000);
        yield* TestClock.adjust(15_000);
        const leftEdit = yield* Queue.take(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(leftEdit, {
          _tag: "EditMessage",
          visitId: "visit-10000",
          kind: "left",
        });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "applies an acknowledge input",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([{ guest: true, at: 0 }]);
        const acknowledges = Stream.fromEffect(
          Effect.sleep(Duration.millis(10_500)).pipe(
            Effect.map(() => ({ visitId: "visit-10000", by: "staff-b" })),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges }, commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        yield* Queue.take(commandQueue);
        yield* TestClock.adjust(500);
        const coming = yield* Queue.take(commandQueue);
        yield* Fiber.interrupt(machine);

        assert.deepStrictEqual(coming, {
          _tag: "EditMessage",
          visitId: "visit-10000",
          kind: "coming",
          by: "staff-b",
        });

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
        const occupancy = Stream.fromIterable([{ guest: true, at: 0 }]).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(5_000)).pipe(
                Effect.map(() => ({ guest: false, at: 5_000 })),
              ),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges: Stream.empty }, commandQueue),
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
        const occupancy = Stream.fromIterable([{ guest: true, at: 0 }]);

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges: Stream.empty }, commandQueue),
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
    "keeps one visit when occupancy flickers inside EMPTY_SECONDS",
    () =>
      Effect.gen(function* () {
        const commandQueue = yield* Queue.bounded<Command>(16);
        const occupancy = Stream.fromIterable([{ guest: true, at: 0 }]).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(20_000)).pipe(
                Effect.map(() => ({ guest: false, at: 20_000 })),
              ),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(5_000)).pipe(
                Effect.map(() => ({ guest: true, at: 25_000 })),
              ),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep(Duration.millis(10_000)).pipe(
                Effect.map(() => ({ guest: false, at: 35_000 })),
              ),
            ),
          ),
        );

        const machine = yield* Effect.forkDetach(
          runVisitMachine({ settings, occupancy, acknowledges: Stream.empty }, commandQueue),
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(50_000);
        const commands = yield* Queue.takeAll(commandQueue);
        yield* Fiber.interrupt(machine);

        const waits = commands.filter((command) => command._tag === "SendWaitMessage");
        assert.strictEqual(waits.length, 1);
        assert.deepStrictEqual(commands[commands.length - 1], {
          _tag: "EditMessage",
          visitId: "visit-10000",
          kind: "left",
        });
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
