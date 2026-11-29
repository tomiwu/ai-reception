import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Fiber, Queue, type Scope, Stream } from "effect";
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
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
