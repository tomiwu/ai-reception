import { Clock, Duration, Effect, Option, Queue, Ref, Semaphore, Stream } from "effect";
import {
  type Command,
  nextWakeUp,
  type Occupancy,
  step,
  type VisitInput,
  type VisitSettings,
  type VisitState,
} from "../core/visit.ts";
import { VisitNotifyGate } from "./VisitNotifyGate.ts";

export type AcknowledgeEvent = {
  readonly visitId: string;
  readonly by: string;
  readonly reason?: Extract<VisitInput, { readonly _tag: "Dismiss" }>["reason"];
};

export type CameraSignal = { readonly _tag: "CameraStale" | "CameraOk"; readonly at: number };

export type VisitMachineOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
  readonly acknowledges: Stream.Stream<AcknowledgeEvent>;
  readonly dismisses: Stream.Stream<AcknowledgeEvent>;
  readonly camera: Stream.Stream<CameraSignal>;
};

const occupancyInput = (occupancy: Occupancy): VisitInput => ({
  _tag: "Occupancy",
  guest: occupancy.guest,
  staff: occupancy.staff,
  at: occupancy.at,
});

const acknowledgeInput = (event: AcknowledgeEvent): VisitInput => ({
  _tag: "Acknowledge",
  visitId: event.visitId,
  by: event.by,
});

const dismissInput = (event: AcknowledgeEvent): VisitInput => ({
  _tag: "Dismiss",
  visitId: event.visitId,
  by: event.by,
  ...(event.reason === undefined ? {} : { reason: event.reason }),
});

export const runVisitMachine = (
  options: VisitMachineOptions,
  commandQueue: Queue.Enqueue<Command>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const notifyGate = yield* Effect.serviceOption(VisitNotifyGate);
    const stateRef = yield* Option.match(notifyGate, {
      onNone: () => Ref.make<VisitState>({ _tag: "Idle" }),
      onSome: (gate) => Effect.succeed(gate),
    });
    const wakeups = yield* Queue.unbounded<void>();
    const oneAtATime = yield* Semaphore.make(1);
    const apply = (input: VisitInput) =>
      oneAtATime.withPermits(1)(
        Effect.gen(function* () {
          const commands = yield* Ref.modify(stateRef, (state) => {
            const result = step(options.settings, state, input);
            return [result.commands, result.state] as const;
          });
          yield* Effect.forEach(commands, (command) => Queue.offer(commandQueue, command), {
            discard: true,
          });
        }),
      );

    const scheduler = Effect.forever(
      Effect.gen(function* () {
        const state = yield* Ref.get(stateRef);
        const wakeAt = nextWakeUp(options.settings, state);
        const now = yield* Clock.currentTimeMillis;
        if (wakeAt !== undefined && now >= wakeAt) {
          yield* apply({ _tag: "Tick", now });
          return;
        }
        if (wakeAt === undefined) {
          yield* Queue.take(wakeups);
          return;
        }
        yield* Effect.sleep(Duration.millis(wakeAt - now)).pipe(
          Effect.raceFirst(Queue.take(wakeups).pipe(Effect.asVoid)),
        );
      }),
    );

    const inputs = Stream.merge(
      Stream.merge(
        Stream.merge(
          options.occupancy.pipe(Stream.map(occupancyInput)),
          options.acknowledges.pipe(Stream.map(acknowledgeInput)),
        ),
        options.dismisses.pipe(Stream.map(dismissInput)),
      ),
      options.camera.pipe(Stream.map((signal): VisitInput => signal)),
    );

    yield* scheduler.pipe(Effect.forkChild);

    yield* Stream.concat(inputs, Stream.never).pipe(
      Stream.runForEach((input) =>
        Effect.gen(function* () {
          yield* apply(input);
          yield* Queue.offer(wakeups, undefined);
        }),
      ),
    );
  });

export const commandStream = (queue: Queue.Dequeue<Command>): Stream.Stream<Command> =>
  Stream.fromQueue(queue);
