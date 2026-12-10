import { Clock, Duration, Effect, Queue, Ref, Semaphore, Stream } from "effect";
import {
  type Command,
  isOpenVisit,
  nextWakeUp,
  type Occupancy,
  step,
  type VisitInput,
  type VisitSettings,
  visitLogEvents,
} from "../core/visit.ts";
import { VisitNotifyGate } from "./VisitNotifyGate.ts";
import { VisitStateStore } from "./VisitStateStore.ts";

export type AcknowledgeEvent = {
  readonly visitId: string;
  readonly by: string;
  readonly reason?: "false_alarm";
};

export type CameraSignal = { readonly _tag: "CameraStale" | "CameraOk"; readonly at: number };

export type VisitMachineOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
  readonly acknowledges: Stream.Stream<AcknowledgeEvent>;
  readonly dismisses: Stream.Stream<AcknowledgeEvent>;
  readonly camera: Stream.Stream<CameraSignal>;
  // `FirstAlertSent` after the Telegram alert went out.
  readonly extraInputs?: Stream.Stream<VisitInput>;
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
): Effect.Effect<void, never, VisitNotifyGate | VisitStateStore> =>
  Effect.gen(function* () {
    const stateRef = yield* VisitNotifyGate;
    const visitStore = yield* VisitStateStore;
    const lastFrame = yield* Ref.make({ guest: 0, staff: 0 });
    const wakeups = yield* Queue.unbounded<void>();
    const oneAtATime = yield* Semaphore.make(1);
    const apply = (input: VisitInput) =>
      oneAtATime.withPermits(1)(
        Effect.gen(function* () {
          if (input._tag === "Occupancy") {
            yield* Ref.set(lastFrame, { guest: input.guest ? 1 : 0, staff: input.staff ? 1 : 0 });
          }
          const before = yield* Ref.get(stateRef);
          const result = step(options.settings, before, input);
          yield* Ref.set(stateRef, result.state);
          const visitId = [result.state, before].find(isOpenVisit)?.visitId;
          const counts = yield* Ref.get(lastFrame);
          yield* Effect.forEach(
            visitLogEvents(before, input, result),
            (event) => Effect.logInfo({ ...event, visitId, ...counts }),
            { discard: true },
          );
          yield* visitStore.saveState(result.state);
          yield* Effect.forEach(result.commands, (command) => Queue.offer(commandQueue, command), {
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

    const inputs = [
      options.acknowledges.pipe(Stream.map(acknowledgeInput)),
      options.dismisses.pipe(Stream.map(dismissInput)),
      options.camera,
      options.extraInputs ?? Stream.never,
    ].reduce<Stream.Stream<VisitInput>>(
      (merged, next) => Stream.merge(merged, next),
      options.occupancy.pipe(Stream.map(occupancyInput)),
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
