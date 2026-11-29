import { Clock, Duration, Effect, Queue, Ref, Stream } from "effect";
import {
  type Command,
  type Occupancy,
  type VisitInput,
  type VisitSettings,
  type VisitState,
  nextWakeUp,
  step,
} from "../core/visit.js";

export type AcknowledgeEvent = {
  readonly visitId: string;
  readonly by: string;
};

export type VisitMachineOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
  readonly acknowledges: Stream.Stream<AcknowledgeEvent>;
};

const toOccupancyInput = (occupancy: Occupancy): VisitInput => ({
  _tag: "Occupancy",
  guest: occupancy.guest,
  at: occupancy.at,
});

const applyStep = (
  settings: VisitSettings,
  state: VisitState,
  input: VisitInput,
  commandQueue: Queue.Enqueue<Command>,
): Effect.Effect<VisitState, never, never> =>
  Effect.gen(function* () {
    const result = step(settings, state, input);
    yield* Effect.forEach(result.commands, (command) => Queue.offer(commandQueue, command));
    return result.state;
  });

export const runVisitMachine = (
  options: VisitMachineOptions,
  commandQueue: Queue.Enqueue<Command>,
): Effect.Effect<void, never, Clock.Clock> =>
  Effect.gen(function* () {
    const stateRef = yield* Ref.make<VisitState>({ _tag: "Idle" });
    const wakeSignal = yield* Queue.unbounded<void>();

    const bump = Queue.offer(wakeSignal, undefined);

    const handleInput = (input: VisitInput) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(stateRef);
        const next = yield* applyStep(options.settings, state, input, commandQueue);
        yield* Ref.set(stateRef, next);
        yield* bump;
      });

    const scheduler = Effect.gen(function* () {
      while (true) {
        const state = yield* Ref.get(stateRef);
        const wake = nextWakeUp(options.settings, state);
        if (wake === undefined) {
          yield* Queue.take(wakeSignal);
          continue;
        }
        const now = yield* Clock.currentTimeMillis;
        const delay = wake - now;
        if (delay > 0) {
          yield* Effect.sleep(Duration.millis(delay)).pipe(
            Effect.raceFirst(Queue.take(wakeSignal).pipe(Effect.asVoid)),
          );
        }
        const stateBeforeTick = yield* Ref.get(stateRef);
        if (stateBeforeTick._tag === "Idle") {
          continue;
        }
        const nowAtTick = yield* Clock.currentTimeMillis;
        const next = yield* applyStep(
          options.settings,
          stateBeforeTick,
          { _tag: "Tick", now: nowAtTick },
          commandQueue,
        );
        yield* Ref.set(stateRef, next);
        yield* bump;
      }
    });

    const inputStream = Stream.merge(
      options.occupancy.pipe(Stream.map(toOccupancyInput)),
      options.acknowledges.pipe(
        Stream.map((value) => ({
          _tag: "Acknowledge" as const,
          visitId: value.visitId,
          by: value.by,
        })),
      ),
    );

    yield* Effect.forkDetach(scheduler);

    yield* Stream.concat(inputStream, Stream.never).pipe(
      Stream.mapEffect(handleInput),
      Stream.runDrain,
    );
  });

export const commandStream = (queue: Queue.Dequeue<Command>): Stream.Stream<Command> =>
  Stream.fromQueue(queue);
