import { Clock, Effect, Option, Queue, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { Frame } from "../frames/FrameSource.ts";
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
import { ActiveVisit, type ButtonTap, Updates } from "../notify/Updates.ts";
import { guestLeftReplyText, staffCameReplyText } from "../notify/messages.ts";
import type { NotifierEditKind } from "../notify/Visit.ts";
import { ClientApiEvents } from "../web/api/ClientApiEvents.ts";
import { ClientFeedback } from "../web/api/ClientFeedback.ts";
import { FeedbackSink } from "../web/api/FeedbackSink.ts";
import { AlertFrames } from "./AlertFrames.ts";
import { AlertOutcomeService } from "./AlertOutcomeService.ts";
import {
  type AcknowledgeEvent,
  type CameraSignal,
  commandStream,
  runVisitMachine,
} from "./VisitMachine.ts";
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
  outcome: AlertOutcomeService["Service"] | undefined,
  alertFrames: AlertFrames["Service"] | undefined,
  timeZone: string,
) =>
  Effect.gen(function* () {
    const notifier = yield* Notifier;
    const review = yield* Review;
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
    if (command._tag === "SendWaitMessage") {
      let alertPhoto: Frame | undefined;
      if (alertFrames !== undefined) {
        const photo = yield* alertFrames.takeAlertPhoto();
        if (Option.isNone(photo)) {
          yield* Ref.set(notifyGate, {
            _tag: "Present",
            waitingSince: command.startedAt - waitMs,
          });
          yield* Effect.logInfo({
            event: "alert_skipped_no_photo_frame",
            visitId: command.visitId,
          });
          return;
        }
        alertPhoto = photo.value;
      }
      yield* Ref.update(startedAtRef, (items) =>
        new Map(items).set(command.visitId, command.startedAt),
      );
      yield* Ref.set(activeVisit, Option.some(command.visitId));
      // The wait starts `waitMs` after the frame where the guest zone became occupied.
      // The alert feedback buttons label that frame.
      const waitSinceAt = command.startedAt - waitMs;
      yield* review.registerAlertFrame(command.visitId, String(waitSinceAt));
      if (outcome !== undefined) {
        yield* outcome.start(command.visitId, waitSinceAt, command.startedAt);
      }
      if (clientApi !== undefined) {
        yield* clientApi.onCommand(command, now);
      }
      yield* runNotify(
        notifier.sendWait(
          {
            visitId: command.visitId,
            startedAtMillis: command.startedAt,
          },
          alertPhoto,
        ),
      );
      if (alertFrames !== undefined) {
        yield* alertFrames.clearAlertPhoto();
        yield* alertFrames.markAlert(command.visitId, waitSinceAt, command.startedAt);
      }
      return;
    }

    // After the reminder check. Thus the bar app gets no reminder that Telegram does not get.
    if (clientApi !== undefined) {
      yield* clientApi.onCommand(command, now);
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

    if (command._tag === "SendEventReply") {
      const text =
        command.kind === "staff_came"
          ? staffCameReplyText(command.atMillis, command.waitedSeconds, timeZone)
          : guestLeftReplyText(command.atMillis, command.waitedSeconds, timeZone);
      yield* runNotify(notifier.sendEventReply(visit, text));
      if (command.kind === "guest_left") {
        yield* Ref.set(activeVisit, Option.none());
        yield* Ref.update(startedAtRef, (items) => {
          const next = new Map(items);
          next.delete(command.visitId);
          return next;
        });
      }
      return;
    }

    const editKind: NotifierEditKind =
      command.kind === "coming"
        ? { _tag: "Coming", name: command.by ?? "Staff", atMillis: now }
        : command.kind === "false_alarm"
          ? { _tag: "FalseAlarm" }
          : { _tag: "CameraUnavailable" };
    yield* runNotify(notifier.edit(visit, editKind));
  });

export const runReception = (
  options: ReceptionOptions,
): Effect.Effect<
  void,
  never,
  ActiveVisit | Notifier | Review | Updates | VisitNotifyGate | SettingsConfig
> =>
  Effect.gen(function* () {
    const commandQueue = yield* Queue.bounded<Command>(64);
    const updates = yield* Updates;
    const activeVisit = yield* ActiveVisit;
    const notifyGate = yield* VisitNotifyGate;
    const startedAtRef = yield* Ref.make(new Map<string, number>());
    const config = yield* SettingsConfig;
    const timeZone = config.tz ?? "Europe/Warsaw";
    const alertFrames = Option.getOrUndefined(yield* Effect.serviceOption(AlertFrames));
    // The client API and the feedback services are optional. Tests of the visit flow run without them.
    const clientApi = Option.getOrUndefined(yield* Effect.serviceOption(ClientApiEvents));
    const barFeedback = Option.getOrUndefined(yield* Effect.serviceOption(ClientFeedback));
    const outcome = Option.getOrUndefined(yield* Effect.serviceOption(AlertOutcomeService));
    const feedbackSink = Option.getOrUndefined(yield* Effect.serviceOption(FeedbackSink));
    // Each "I am coming" tap in Telegram is an alert answer.
    const recordTap = (tap: ButtonTap) =>
      feedbackSink === undefined
        ? Effect.void
        : Effect.flatMap(Clock.currentTimeMillis, (at) =>
            feedbackSink.record({
              alertId: tap.visitId,
              action: tap.action,
              channel: "telegram",
              by: tap.from,
              at,
            }),
          );

    const telegramAcks = yield* Queue.unbounded<AcknowledgeEvent>();
    const telegramDismisses = yield* Queue.unbounded<AcknowledgeEvent>();
    yield* updates.run.pipe(Effect.forkChild);
    yield* updates.taps.pipe(
      Stream.tap(recordTap),
      Stream.runForEach((tap) =>
        tap.action === "coming"
          ? Queue.offer(telegramAcks, { visitId: tap.visitId, by: tap.from })
          : Queue.offer(telegramDismisses, {
              visitId: tap.visitId,
              by: tap.from,
              reason: "false_alarm",
            }),
      ),
      Effect.forkChild,
    );
    yield* commandStream(commandQueue).pipe(
      Stream.runForEach((command) =>
        handleCommand(
          command,
          startedAtRef,
          activeVisit,
          notifyGate,
          options.settings.waitMs,
          clientApi,
          outcome,
          alertFrames,
          timeZone,
        ),
      ),
      Effect.forkChild,
    );

    yield* runVisitMachine(
      {
        settings: options.settings,
        occupancy: options.occupancy,
        acknowledges: Stream.merge(
          Stream.fromQueue(telegramAcks),
          barFeedback?.acknowledges ?? Stream.never,
        ),
        dismisses: Stream.merge(
          Stream.fromQueue(telegramDismisses),
          barFeedback?.dismisses ?? Stream.never,
        ),
        camera: options.camera,
      },
      commandQueue,
    );
  });
