import { Clock, Duration, Effect, Option, Queue, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { Frame } from "../frames/FrameSource.ts";
import {
  acceptsReminder,
  type Command,
  isOpenVisit,
  type Occupancy,
  type VisitInput,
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
import { AlertPhotoConfirm } from "./AlertPhotoConfirm.ts";
import { AlertOutcomeService } from "./AlertOutcomeService.ts";
import {
  type AcknowledgeEvent,
  type CameraSignal,
  commandStream,
  runVisitMachine,
} from "./VisitMachine.ts";
import { VisitNotifyGate } from "./VisitNotifyGate.ts";
import { VisitStateStore } from "./VisitStateStore.ts";

export type ReceptionOptions = {
  readonly settings: VisitSettings;
  readonly occupancy: Stream.Stream<Occupancy>;
  readonly camera: Stream.Stream<CameraSignal>;
};

const millisToSeconds = (millis: number): number => Math.max(0, Math.floor(millis / 1000));

const logTelegramFailure = (error: TelegramError) =>
  Effect.logWarning(`Telegram ${error.method} failed: ${error.description}`);

const runNotify = (effect: Effect.Effect<void, TelegramError>) =>
  effect.pipe(Effect.catchTag("TelegramError", logTelegramFailure));

type WaitCommand = Extract<Command, { readonly _tag: "SendWaitMessage" }>;

type CommandDeps = {
  readonly startedAtRef: Ref.Ref<Map<string, number>>;
  readonly activeVisit: Ref.Ref<Option.Option<string>>;
  readonly notifyGate: Ref.Ref<VisitState>;
  readonly visitStore: VisitStateStore["Service"];
  readonly waitMs: number;
  readonly clientApi: ClientApiEvents["Service"] | undefined;
  readonly outcome: AlertOutcomeService["Service"] | undefined;
  readonly alertFrames: AlertFrames["Service"] | undefined;
  readonly alertConfirm: AlertPhotoConfirm["Service"] | undefined;
  // Checks a blocked alert again after the retry time.
  readonly retryLater: (command: WaitCommand) => Effect.Effect<void>;
  readonly timeZone: string;
  readonly visitInputs: Queue.Enqueue<VisitInput>;
};

// A blocked alert is checked again only while its visit waits for staff.
const stillWaits = (state: VisitState, visitId: string): boolean =>
  isOpenVisit(state) && state.visitId === visitId && !state.acknowledged;

const handleCommand = (
  command: Command,
  {
    startedAtRef,
    activeVisit,
    notifyGate,
    visitStore,
    waitMs,
    clientApi,
    outcome,
    alertFrames,
    alertConfirm,
    retryLater,
    timeZone,
    visitInputs,
  }: CommandDeps,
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
      // The wait starts `waitMs` after the frame where the guest zone became occupied.
      // The alert feedback buttons label that frame.
      const waitSinceAt = command.startedAt - waitMs;
      const photo =
        alertFrames === undefined
          ? Option.none<Frame>()
          : yield* alertFrames.alertPhotoSince(waitSinceAt);
      // No frame shows the waiting guest. Then there is no alert and no message for this visit.
      if (alertFrames !== undefined && Option.isNone(photo)) {
        yield* Effect.logInfo({ event: "alert_skipped_no_photo_frame", visitId: command.visitId });
        return;
      }
      if (alertConfirm !== undefined && Option.isSome(photo)) {
        const confirmed = yield* alertConfirm.confirm(photo.value, command.visitId);
        if (confirmed._tag === "Blocked") {
          yield* Effect.logInfo({ event: "alert_blocked_by_gemini", visitId: command.visitId });
          yield* retryLater(command);
          return;
        }
        if (confirmed._tag === "Fallback") {
          yield* Effect.logWarning({
            event: "alert_confirm_fallback",
            visitId: command.visitId,
            reason: confirmed.reason,
          });
        }
      }
      yield* Ref.update(startedAtRef, (items) =>
        new Map(items).set(command.visitId, command.startedAt),
      );
      yield* Ref.set(activeVisit, Option.some(command.visitId));
      yield* review.registerAlertFrame(command.visitId, String(waitSinceAt));
      if (outcome !== undefined) {
        yield* outcome.start(command.visitId, waitSinceAt, command.startedAt);
      }
      if (clientApi !== undefined) {
        yield* clientApi.onCommand(command, now);
      }
      const sent = yield* notifier
        .sendWait(
          { visitId: command.visitId, startedAtMillis: command.startedAt },
          Option.getOrUndefined(photo),
        )
        .pipe(Effect.tapError(logTelegramFailure), Effect.option);
      if (Option.isSome(sent)) {
        yield* visitStore.setTelegramMessages([sent.value]);
        yield* Queue.offer(visitInputs, { _tag: "FirstAlertSent", at: now });
      }
      return;
    }

    // A visit without a first alert gets no later message and no bar app event.
    const startedAtMillis = (yield* Ref.get(startedAtRef)).get(command.visitId);
    if (startedAtMillis === undefined) {
      return;
    }
    // After the reminder check. Thus the bar app gets no reminder that Telegram does not get.
    if (clientApi !== undefined) {
      yield* clientApi.onCommand(command, now);
    }

    if (command._tag === "EndVisit") {
      yield* Ref.update(activeVisit, (active) =>
        Option.filter(active, (visitId) => visitId !== command.visitId),
      );
      yield* Ref.update(startedAtRef, (items) => {
        const next = new Map(items);
        next.delete(command.visitId);
        return next;
      });
      // The next visit must not reply to the messages of this visit after a restart.
      yield* visitStore.setTelegramMessages([]);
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
      if (command.kind === "guest_left" && outcome !== undefined) {
        yield* outcome.noteVisitGone(command.visitId);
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
  ActiveVisit | Notifier | Review | Updates | VisitNotifyGate | SettingsConfig | VisitStateStore
> =>
  Effect.gen(function* () {
    const commandQueue = yield* Queue.bounded<Command>(64);
    const updates = yield* Updates;
    const activeVisit = yield* ActiveVisit;
    const notifyGate = yield* VisitNotifyGate;
    const visitStore = yield* VisitStateStore;
    const notifier = yield* Notifier;
    // A visit restored after a restart with a sent first alert gets its later messages
    // (reminders, "Staff came", "Guest left") as replies to the same alert.
    const restored = yield* Ref.get(notifyGate);
    const restoredAlert = isOpenVisit(restored) && restored.firstAlertSent ? restored : undefined;
    const startedAtRef = yield* Ref.make(
      new Map(
        restoredAlert === undefined ? [] : [[restoredAlert.visitId, restoredAlert.startedAt]],
      ),
    );
    if (restoredAlert !== undefined) {
      yield* Ref.set(activeVisit, Option.some(restoredAlert.visitId));
      const [message] = yield* visitStore.telegramMessages();
      if (message !== undefined) {
        yield* notifier.restoreVisitMessage(restoredAlert.visitId, message);
      }
    }
    const config = yield* SettingsConfig;
    const timeZone = config.tz ?? "Europe/Warsaw";
    const alertFrames = Option.getOrUndefined(yield* Effect.serviceOption(AlertFrames));
    const alertConfirm = Option.getOrUndefined(yield* Effect.serviceOption(AlertPhotoConfirm));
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
    const retryMs = (config.alertGeminiRetrySeconds ?? 120) * 1_000;
    const retries = yield* Queue.unbounded<WaitCommand>();
    const visitInputs = yield* Queue.unbounded<VisitInput>();
    const deps: CommandDeps = {
      startedAtRef,
      activeVisit,
      notifyGate,
      visitStore,
      waitMs: options.settings.waitMs,
      clientApi,
      outcome,
      alertFrames,
      alertConfirm,
      retryLater: (command) =>
        Effect.sleep(Duration.millis(retryMs)).pipe(
          Effect.andThen(Queue.offer(retries, command)),
          Effect.forkChild,
          Effect.asVoid,
        ),
      timeZone,
      visitInputs,
    };
    const dueRetries = Stream.fromQueue(retries).pipe(
      Stream.filterEffect((command) =>
        Effect.map(Ref.get(notifyGate), (state) => stillWaits(state, command.visitId)),
      ),
    );
    yield* Stream.merge(commandStream(commandQueue), dueRetries).pipe(
      Stream.runForEach((command) => handleCommand(command, deps)),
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
        extraInputs: Stream.fromQueue(visitInputs),
      },
      commandQueue,
    );
  });
