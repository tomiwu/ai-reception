import { Clock, Effect, Option, Queue, Ref, Stream } from "effect";
import type { Command, Occupancy, VisitSettings } from "../core/visit.js";
import { ActiveVisit } from "../notify/Updates.js";
import { Notifier } from "../notify/Notifier.js";
import type { TelegramError } from "../notify/TelegramClient.js";
import type { NotifierEditKind } from "../notify/Visit.js";
import { Updates, type ButtonTap } from "../notify/Updates.js";
import { commandStream, runVisitMachine, type AcknowledgeEvent } from "./VisitMachine.js";

export type ReceptionOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
};

const millisToSeconds = (millis: number): number => Math.max(0, Math.floor(millis / 1000));

const handleCommand = (
  command: Command,
  startedAtRef: Ref.Ref<Map<string, number>>,
  activeVisit: Ref.Ref<Option.Option<string>>,
) =>
  Effect.gen(function* () {
    const notifier = yield* Notifier;
    const now = yield* Clock.currentTimeMillis;
    const map = yield* Ref.get(startedAtRef);
    const startedAtMillis = map.get(command.visitId);

    const visit = (startedAt: number) => ({
      visitId: command.visitId,
      startedAtMillis: startedAt,
    });

    const runNotify = (effect: Effect.Effect<void, TelegramError>) =>
      effect.pipe(
        Effect.catchTag("TelegramError", (error) =>
          Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`),
        ),
      );

    switch (command._tag) {
      case "SendWaitMessage":
        yield* Ref.update(startedAtRef, (items) => {
          const next = new Map(items);
          next.set(command.visitId, command.startedAt);
          return next;
        });
        yield* Ref.set(activeVisit, Option.some(command.visitId));
        yield* runNotify(notifier.sendWait(visit(command.startedAt)));
        return;
      case "SendReminder": {
        if (startedAtMillis === undefined) {
          return;
        }
        yield* runNotify(
          notifier.sendReminder(
            visit(startedAtMillis),
            command.n,
            millisToSeconds(command.waitedSeconds),
          ),
        );
        return;
      }
      case "EditMessage": {
        if (startedAtMillis === undefined) {
          return;
        }
        const editKind: NotifierEditKind =
          command.kind === "coming"
            ? { _tag: "Coming", name: command.by ?? "Staff", atMillis: now }
            : {
                _tag: "GuestLeft",
                waitedSeconds: millisToSeconds(now - startedAtMillis),
              };
        yield* runNotify(notifier.edit(visit(startedAtMillis), editKind));
        if (command.kind === "left") {
          yield* Ref.set(activeVisit, Option.none());
          yield* Ref.update(startedAtRef, (items) => {
            const next = new Map(items);
            next.delete(command.visitId);
            return next;
          });
        }
        return;
      }
    }
  });

const acknowledgeStream = (taps: Stream.Stream<ButtonTap>): Stream.Stream<AcknowledgeEvent> =>
  taps.pipe(
    Stream.map((tap) => ({
      visitId: tap.visitId,
      by: tap.from,
    })),
  );

export const runReception = (
  options: ReceptionOptions,
): Effect.Effect<void, never, Notifier | Updates | Clock.Clock | ActiveVisit> =>
  Effect.gen(function* () {
    const commandQueue = yield* Queue.bounded<Command>(64);
    const updates = yield* Updates;
    const activeVisit = yield* ActiveVisit;
    const startedAtRef = yield* Ref.make(new Map<string, number>());

    yield* updates.run.pipe(Effect.forkChild);

    const handleCommands = Effect.forever(
      commandStream(commandQueue).pipe(
        Stream.runForEach((command) =>
          handleCommand(command, startedAtRef, activeVisit).pipe(Effect.asVoid),
        ),
      ),
    );

    yield* handleCommands.pipe(Effect.forkChild);

    yield* runVisitMachine(
      {
        settings: options.settings,
        occupancy: options.occupancy,
        acknowledges: acknowledgeStream(updates.taps),
      },
      commandQueue,
    );
  });
