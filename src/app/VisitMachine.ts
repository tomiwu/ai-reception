import { Clock, Duration, Effect, Option, Queue, Ref, Semaphore, Stream } from "effect";
import {
  type Command,
  isOpenVisit,
  nextWakeUp,
  type Occupancy,
  step,
  type VisitInput,
  type VisitLogEvent,
  type VisitSettings,
  type VisitState,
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
  /** Extra inputs for tests (for example `FirstAlertSent`). */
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

const visitIdOf = (state: VisitState): string | undefined =>
  isOpenVisit(state) ? state.visitId : undefined;

const logVisitEvents = (
  before: VisitState,
  after: VisitState,
  commands: ReadonlyArray<Command>,
  guest: number,
  staff: number,
) => {
  const visitId = visitIdOf(after) ?? visitIdOf(before);
  const counts = { visitId, guest, staff };
  const logs: Array<Effect.Effect<void>> = [];
  const log = (event: VisitLogEvent, reason: string) => {
    logs.push(Effect.logInfo({ event, reason, ...counts }));
  };
  if (before._tag !== "Waiting" && before._tag !== "Leaving" && isOpenVisit(after)) {
    log("visit_opened", "wait_threshold");
  }
  if (before._tag === "Waiting" && after._tag === "Leaving") {
    log("visit_gap_started", "guest_empty");
  }
  if (before._tag === "Leaving" && after._tag === "Waiting") {
    log("visit_gap_ended", "guest_back");
  }
  for (const command of commands) {
    if (command._tag === "SendReminder") {
      log("visit_reminder", `n=${command.n}`);
    }
    if (command._tag === "SendEventReply" && command.kind === "staff_came") {
      log("visit_staff_came", "staff_zone");
    }
    if (command._tag === "SendEventReply" && command.kind === "guest_left") {
      log("visit_guest_left", "gone");
    }
    if (command._tag === "EndVisit") {
      log("visit_closed", "end_visit");
    }
  }
  return Effect.all(logs, { discard: true });
};

export const runVisitMachine = (
  options: VisitMachineOptions,
  commandQueue: Queue.Enqueue<Command>,
): Effect.Effect<void, never, VisitNotifyGate | VisitStateStore> =>
  Effect.gen(function* () {
    const notifyGate = yield* Effect.serviceOption(VisitNotifyGate);
    const visitStore = yield* Effect.serviceOption(VisitStateStore);
    const stateRef = yield* Option.match(notifyGate, {
      onNone: () => Ref.make<VisitState>({ _tag: "Idle" }),
      onSome: (gate) => Effect.succeed(gate),
    });
    const lastCounts = yield* Ref.make({ guest: 0, staff: 0 });
    const wakeups = yield* Queue.unbounded<void>();
    const oneAtATime = yield* Semaphore.make(1);
    const apply = (input: VisitInput) =>
      oneAtATime.withPermits(1)(
        Effect.gen(function* () {
          if (input._tag === "Occupancy") {
            yield* Ref.set(lastCounts, {
              guest: input.guest ? 1 : 0,
              staff: input.staff ? 1 : 0,
            });
          }
          const counts = yield* Ref.get(lastCounts);
          const [result, before] = yield* Ref.modify(stateRef, (stateBefore) => {
            const stepped = step(options.settings, stateBefore, input);
            return [[stepped, stateBefore] as const, stepped.state];
          });
          yield* logVisitEvents(before, result.state, result.commands, counts.guest, counts.staff);
          yield* Option.match(visitStore, {
            onNone: () => Effect.void,
            onSome: (store) => store.saveState(result.state),
          });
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

    const inputs = Stream.merge(
      Stream.merge(
        Stream.merge(
          Stream.merge(
            options.occupancy.pipe(Stream.map(occupancyInput)),
            options.acknowledges.pipe(Stream.map(acknowledgeInput)),
          ),
          options.dismisses.pipe(Stream.map(dismissInput)),
        ),
        options.camera.pipe(Stream.map((signal): VisitInput => signal)),
      ),
      options.extraInputs ?? Stream.never,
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

export const applyVisitInput = (
  stateRef: Ref.Ref<VisitState>,
  visitStore: VisitStateStore["Service"] | undefined,
  commandQueue: Queue.Enqueue<Command>,
  settings: VisitSettings,
  input: VisitInput,
  guest: number,
  staff: number,
): Effect.Effect<ReadonlyArray<Command>> =>
  Effect.gen(function* () {
    const before = yield* Ref.get(stateRef);
    const result = step(settings, before, input);
    yield* Ref.set(stateRef, result.state);
    yield* logVisitEvents(before, result.state, result.commands, guest, staff);
    if (input._tag === "FirstAlertSent") {
      yield* Effect.logInfo({
        event: "visit_first_alert",
        visitId: visitIdOf(result.state),
        guest,
        staff,
        reason: "telegram_sent",
      });
    }
    if (visitStore !== undefined) {
      yield* visitStore.saveState(result.state);
    }
    yield* Effect.forEach(result.commands, (command) => Queue.offer(commandQueue, command), {
      discard: true,
    });
    return result.commands;
  });
