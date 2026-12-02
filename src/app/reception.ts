import { Clock, Effect, Option, Queue, Ref, Stream } from "effect";
import {
  acceptsReminder,
  type Command,
  type Occupancy,
  type VisitSettings,
  type VisitState,
} from "../core/visit.ts";
import { Notifier } from "../notify/Notifier.ts";
import { Review } from "../notify/Review.ts";
import type { TelegramError } from "../notify/TelegramClient.ts";
import { ActiveVisit, Updates } from "../notify/Updates.ts";
import type { NotifierEditKind } from "../notify/Visit.ts";
import { ClientApiEvents } from "../web/api/ClientApiEvents.ts";
import { ClientFeedback } from "../web/api/ClientFeedback.ts";
import { FeedbackSink } from "../web/api/FeedbackSink.ts";
import { AlertFrames } from "./AlertFrames.ts";
import { type CameraSignal, commandStream, runVisitMachine } from "./VisitMachine.ts";
import { VisitNotifyGate } from "./VisitNotifyGate.ts";

export type ReceptionOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
  readonly camera: Stream.Stream<CameraSignal>;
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
  notifyGate: Ref.Ref<VisitState>,
  waitMs: number,
  clientApi: ClientApiEvents["Service"] | undefined,
) =>
  Effect.gen(function* () {
    const notifier = yield* Notifier;
    const review = yield* Review;
    const alertFrames = Option.getOrUndefined(yield* Effect.serviceOption(AlertFrames));
    const feedbackSink = Option.getOrUndefined(yield* Effect.serviceOption(FeedbackSink));
    const now = yield* Clock.currentTimeMillis;

    if (command._tag === "SendReminder") {
      const state = yield* Ref.get(notifyGate);
      const active = yield* Ref.get(activeVisit);
      if (
        !acceptsReminder(state, command.visitId) ||
        Option.isNone(active) ||
        active.value !== command.visitId
      ) {
        return;
      }
    }
    // After the reminder check. Thus the bar app gets no reminder that Telegram does not get.
    if (clientApi !== undefined) {
      yield* clientApi.onCommand(command, now);
    }

    if (command._tag === "SendWaitMessage") {
      yield* Ref.update(startedAtRef, (items) =>
        new Map(items).set(command.visitId, command.startedAt),
      );
      yield* Ref.set(activeVisit, Option.some(command.visitId));
      // The wait starts `waitMs` after the frame where the guest zone became occupied.
      // The alert feedback buttons label that frame.
      const waitSinceAt = command.startedAt - waitMs;
      yield* review.registerAlertFrame(command.visitId, String(waitSinceAt));
      if (alertFrames !== undefined) {
        yield* alertFrames.startCollecting(command.visitId, waitSinceAt, command.startedAt);
      }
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

    const waitedSeconds = millisToSeconds(command.waitedSeconds ?? now - startedAtMillis);
    const editKind: NotifierEditKind =
      command.kind === "coming"
        ? { _tag: "Coming", name: command.by ?? "Staff", atMillis: now }
        : command.kind === "serving"
          ? { _tag: "Serving", waitedSeconds }
          : command.kind === "camera_unavailable"
            ? { _tag: "CameraUnavailable" }
            : { _tag: "GuestLeft", waitedSeconds };
    yield* runNotify(notifier.edit(visit, editKind));
    if (command.kind === "coming" && feedbackSink !== undefined) {
      yield* feedbackSink.record({
        alertId: command.visitId,
        action: "coming",
        channel: "telegram",
        by: command.by ?? "staff",
        at: now,
      });
    }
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
): Effect.Effect<
  void,
  never,
  ActiveVisit | AlertFrames | FeedbackSink | Notifier | Review | Updates | VisitNotifyGate
> =>
  Effect.gen(function* () {
    const commandQueue = yield* Queue.bounded<Command>(64);
    const updates = yield* Updates;
    const activeVisit = yield* ActiveVisit;
    const notifyGate = yield* VisitNotifyGate;
    const startedAtRef = yield* Ref.make(new Map<string, number>());
    // The client API is optional. Tests of the visit flow run without it.
    const clientApi = Option.getOrUndefined(yield* Effect.serviceOption(ClientApiEvents));
    const barFeedback = Option.getOrUndefined(yield* Effect.serviceOption(ClientFeedback));

    yield* updates.run.pipe(Effect.forkChild);
    yield* commandStream(commandQueue).pipe(
      Stream.runForEach((command) =>
        handleCommand(
          command,
          startedAtRef,
          activeVisit,
          notifyGate,
          options.settings.waitMs,
          clientApi,
        ),
      ),
      Effect.forkChild,
    );

    yield* runVisitMachine(
      {
        settings: options.settings,
        occupancy: options.occupancy,
        acknowledges: Stream.merge(
          updates.taps.pipe(
            Stream.map((tap) => ({
              visitId: tap.visitId,
              by: tap.from,
            })),
          ),
          barFeedback?.acknowledges ?? Stream.never,
        ),
        dismisses: barFeedback?.dismisses ?? Stream.never,
        camera: options.camera,
      },
      commandQueue,
    );
  });
