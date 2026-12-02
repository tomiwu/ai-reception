import { Clock, Effect, Option, Queue, Ref, Stream } from "effect";
import type { Command, Occupancy, VisitSettings } from "../core/visit.ts";
import { Notifier } from "../notify/Notifier.ts";
import { Review } from "../notify/Review.ts";
import type { TelegramError } from "../notify/TelegramClient.ts";
import { ActiveVisit, Updates } from "../notify/Updates.ts";
import type { NotifierEditKind } from "../notify/Visit.ts";
import { commandStream, runVisitMachine } from "./VisitMachine.ts";

export type ServedAt = {
  readonly at: number;
};

export type ReceptionOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
  readonly served: Stream.Stream<ServedAt>;
};

const millisToSeconds = (millis: number): number => Math.max(0, Math.floor(millis / 1000));

const runNotify = (effect: Effect.Effect<void, TelegramError>) =>
  effect.pipe(
    Effect.catchTag("TelegramError", (error) =>
      Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`),
    ),
  );

const handleCommand = (
  command: Command,
  startedAtRef: Ref.Ref<Map<string, number>>,
  activeVisit: Ref.Ref<Option.Option<string>>,
  waitMs: number,
) =>
  Effect.gen(function* () {
    const notifier = yield* Notifier;
    const review = yield* Review;
    const now = yield* Clock.currentTimeMillis;

    if (command._tag === "SendWaitMessage") {
      yield* Ref.update(startedAtRef, (items) =>
        new Map(items).set(command.visitId, command.startedAt),
      );
      yield* Ref.set(activeVisit, Option.some(command.visitId));
      // The wait starts `waitMs` after the frame where the guest zone became occupied.
      // The alert feedback buttons label that frame.
      yield* review.registerAlertFrame(command.visitId, String(command.startedAt - waitMs));
      yield* runNotify(
        notifier.sendWait({
          visitId: command.visitId,
          startedAtMillis: command.startedAt,
        }),
      );
      return;
    }

    const startedAtMillis = (yield* Ref.get(startedAtRef)).get(command.visitId);
    if (startedAtMillis === undefined) {
      return;
    }
    const visit = { visitId: command.visitId, startedAtMillis };

    if (command._tag === "SendReminder") {
      yield* runNotify(
        notifier.sendReminder(visit, command.n, millisToSeconds(command.waitedSeconds)),
      );
      return;
    }

    const editKind: NotifierEditKind =
      command.kind === "coming"
        ? { _tag: "Coming", name: command.by ?? "Staff", atMillis: now }
        : command.kind === "serving"
          ? {
              _tag: "Serving",
              waitedSeconds: millisToSeconds(command.waitedSeconds ?? now - startedAtMillis),
            }
          : { _tag: "GuestLeft", waitedSeconds: millisToSeconds(now - startedAtMillis) };
    yield* runNotify(notifier.edit(visit, editKind));
    if (command.kind === "left") {
      yield* Ref.set(activeVisit, Option.none());
      yield* Ref.update(startedAtRef, (items) => {
        const next = new Map(items);
        next.delete(command.visitId);
        return next;
      });
    }
  });

export const runReception = (
  options: ReceptionOptions,
): Effect.Effect<void, never, ActiveVisit | Notifier | Review | Updates> =>
  Effect.gen(function* () {
    const commandQueue = yield* Queue.bounded<Command>(64);
    const updates = yield* Updates;
    const activeVisit = yield* ActiveVisit;
    const startedAtRef = yield* Ref.make(new Map<string, number>());

    yield* updates.run.pipe(Effect.forkChild);
    yield* commandStream(commandQueue).pipe(
      Stream.runForEach((command) =>
        handleCommand(command, startedAtRef, activeVisit, options.settings.waitMs),
      ),
      Effect.forkChild,
    );

    yield* runVisitMachine(
      {
        settings: options.settings,
        occupancy: options.occupancy,
        served: options.served,
        acknowledges: updates.taps.pipe(
          Stream.map((tap) => ({
            visitId: tap.visitId,
            by: tap.from,
          })),
        ),
      },
      commandQueue,
    );
  });
