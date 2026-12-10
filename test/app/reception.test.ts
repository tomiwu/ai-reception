import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Queue,
  Ref,
  type Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { cameraStatusStream } from "../../src/app/cameraStatus.ts";
import { AlertOutcomeService } from "../../src/app/AlertOutcomeService.ts";
import { AlertPhotoConfirmPassLive } from "../../src/app/AlertPhotoConfirm.ts";
import { runReception } from "../../src/app/reception.ts";
import { VisitNotifyGateLive } from "../../src/app/VisitNotifyGate.ts";
import {
  makeVisitStateStore,
  VisitStateStore,
  VisitStateStoreMemory,
} from "../../src/app/VisitStateStore.ts";
import { visitGateTestLayer } from "../helpers/visitTestLayers.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { VisitSettings } from "../../src/core/visit.ts";
import type { FrameStreamStatus } from "../../src/frames/frameStream.ts";
import { editMessageText } from "../../src/notify/messages.ts";
import { Notifier, type NotifierService } from "../../src/notify/Notifier.ts";
import {
  NotifierTestLive,
  NotifierTestRecorder,
  type RecordedNotifierCall,
} from "../../src/notify/NotifierTest.ts";
import { Review, ReviewNoop } from "../../src/notify/Review.ts";
import {
  TelegramClient,
  type TelegramClientService,
  TelegramError,
  type TelegramUpdate,
} from "../../src/notify/TelegramClient.ts";
import { alertFalseData } from "../../src/notify/reviewCallbackData.ts";
import { ActiveVisit, UpdatesLive } from "../../src/notify/Updates.ts";
import { type FeedbackPress, FeedbackSink } from "../../src/web/api/FeedbackSink.ts";

const settings: VisitSettings = {
  waitMs: 10_000,
  visitGoneMs: 15_000,
  reopenCooldownMs: 120_000,
  reminderMs: 60_000,
  maxReminders: 5,
};

const noCamera = Stream.never;

const mainChatId = 111111111;

const chatSettings = {
  telegramChatIds: [mainChatId],
} as unknown as Settings;

const textOf = (message: unknown): string => {
  if (typeof message === "string") {
    return message;
  }
  if (Array.isArray(message)) {
    return message.map(String).join(" ");
  }
  return String(message);
};

const callbackUpdate = (
  updateId: number,
  chatId: number,
  data: string,
  fromName = "Owner",
): TelegramUpdate => ({
  updateId,
  callbackQuery: {
    id: `cq-${updateId}`,
    data,
    chatId,
    messageId: 1,
    fromName,
  },
});

const updatesLayer = (
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
  review: Layer.Layer<Review> = ReviewNoop,
) =>
  Layer.mergeAll(
    Layer.succeed(ActiveVisit, activeVisit),
    review,
    UpdatesLive.pipe(
      Layer.provide(Layer.succeed(TelegramClient, client)),
      Layer.provide(Layer.succeed(SettingsConfig, chatSettings)),
      Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
      Layer.provide(review),
    ),
  );

const receptionLayer = (
  activeVisit: Ref.Ref<Option.Option<string>>,
  client: TelegramClientService,
) =>
  Layer.mergeAll(
    Layer.fresh(NotifierTestLive),
    AlertPhotoConfirmPassLive,
    Layer.fresh(VisitStateStoreMemory),
    Layer.fresh(visitGateTestLayer),
    updatesLayer(activeVisit, client),
    Layer.succeed(SettingsConfig, chatSettings),
  );

const blockingClient = (): TelegramClientService => ({
  sendMessage: () => Effect.succeed({ messageId: 1 }),
  sendPhoto: () => Effect.succeed({ messageId: 1 }),
  sendReply: () => Effect.void,
  editMessageText: () => Effect.void,
  editMessageCaption: () => Effect.void,
  editMessageReplyMarkup: () => Effect.void,
  answerCallbackQuery: () => Effect.void,
  getUpdates: () => Effect.never,
});

const queuedClient = (
  batches: Queue.Dequeue<ReadonlyArray<TelegramUpdate>>,
  answers: Ref.Ref<ReadonlyArray<Record<string, unknown>>>,
): TelegramClientService => ({
  sendMessage: () => Effect.succeed({ messageId: 1 }),
  sendPhoto: () => Effect.succeed({ messageId: 1 }),
  sendReply: () => Effect.void,
  editMessageText: () => Effect.void,
  editMessageCaption: () => Effect.void,
  editMessageReplyMarkup: () => Effect.void,
  answerCallbackQuery: (input) =>
    Ref.update(answers, (items) => [
      ...items,
      {
        callback_query_id: input.callbackQueryId,
        ...(input.text === undefined ? {} : { text: input.text }),
      },
    ]).pipe(Effect.asVoid),
  getUpdates: () => Queue.take(batches),
});

const reminderSeconds = (calls: ReadonlyArray<RecordedNotifierCall>): Array<number> =>
  calls.flatMap((call) => (call._tag === "sendReminder" ? [call.waitedSeconds] : []));

const guestHeld = Stream.fromIterable([{ guest: true, staff: false, at: 0 }]);

const guestAt = (leaveAt: number) =>
  Stream.concat(
    guestHeld,
    Stream.fromEffect(
      Effect.sleep(Duration.millis(leaveAt)).pipe(
        Effect.map(() => ({ guest: false, staff: false, at: leaveAt })),
      ),
    ),
  );

const receptionOpts = (
  occupancy: Stream.Stream<{ guest: boolean; staff: boolean; at: number }>,
  camera: Stream.Stream<{ _tag: "CameraStale" | "CameraOk"; at: number }> = noCamera,
) => ({ settings, occupancy, camera });

describe("reception", () => {
  it.effect(
    "registers the frame where the guest zone became occupied for the alert buttons",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const registered = yield* Ref.make<ReadonlyArray<readonly [string, string]>>([]);
        const review = Layer.succeed(Review, {
          consider: () => Effect.void,
          registerAlertFrame: (visitId, frameId) =>
            Ref.update(registered, (items) => [...items, [visitId, frameId] as const]),
          handleCallback: () => Effect.void,
        });
        const fiber = yield* runReception(
          receptionOpts(Stream.fromIterable([{ guest: true, staff: false, at: 4_000 }])),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.fresh(NotifierTestLive),
              VisitStateStoreMemory,
              visitGateTestLayer,
              updatesLayer(activeVisit, blockingClient(), review),
              Layer.succeed(SettingsConfig, chatSettings),
            ),
          ),
          Effect.forkDetach,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(15_000);
        assert.deepStrictEqual(yield* Ref.get(registered), [["visit-14000", "4000"]]);
        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "starts the alert outcome and records a Telegram tap as coming feedback",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const batches = yield* Queue.unbounded<ReadonlyArray<TelegramUpdate>>();
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const presses = yield* Ref.make<ReadonlyArray<FeedbackPress>>([]);
        const starts = yield* Ref.make<ReadonlyArray<readonly [string, number, number]>>([]);
        const feedbackLayer = Layer.mergeAll(
          Layer.succeed(FeedbackSink, {
            record: (press) => Ref.update(presses, (items) => [...items, press]),
          }),
          Layer.succeed(AlertOutcomeService, {
            start: (alertId, waitSinceAt, alertAt) =>
              Ref.update(starts, (items) => [...items, [alertId, waitSinceAt, alertAt] as const]),
            noteExplicit: () => Effect.void,
            noteVisitGone: () => Effect.void,
          }),
        );
        const fiber = yield* runReception(receptionOpts(guestHeld)).pipe(
          Effect.provide(
            Layer.mergeAll(
              receptionLayer(activeVisit, queuedClient(batches, answers)),
              feedbackLayer,
            ),
          ),
          Effect.forkDetach,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_001);
        assert.deepStrictEqual(yield* Ref.get(starts), [["visit-10000", 0, 10_000]]);

        yield* Queue.offer(batches, [callbackUpdate(1, mainChatId, "ack:visit-10000")]);
        yield* TestClock.adjust(1_000);
        assert.deepStrictEqual(yield* Ref.get(presses), [
          {
            alertId: "visit-10000",
            action: "coming",
            channel: "telegram",
            by: "Owner",
            at: 10_001,
          },
        ]);
        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "records false_alarm feedback, stops reminders, and edits the alert",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const batches = yield* Queue.unbounded<ReadonlyArray<TelegramUpdate>>();
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const presses = yield* Ref.make<ReadonlyArray<FeedbackPress>>([]);
        const feedbackLayer = Layer.succeed(FeedbackSink, {
          record: (press) => Ref.update(presses, (items) => [...items, press]),
        });
        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception(receptionOpts(guestHeld)).pipe(Effect.forkDetach);
          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_001);
          yield* Queue.offer(batches, [
            callbackUpdate(1, mainChatId, alertFalseData("visit-10000")),
          ]);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* TestClock.adjust(1_000);
          yield* TestClock.adjust(120_000);
          const calls = yield* recorder.calls;
          assert.deepStrictEqual(yield* Ref.get(presses), [
            {
              alertId: "visit-10000",
              action: "false_alert",
              channel: "telegram",
              by: "Owner",
              at: 10_001,
            },
          ]);
          assert.deepStrictEqual(calls.filter((call) => call._tag === "sendReminder").length, 0);
          const edit = calls.find((call) => call._tag === "edit");
          assert.strictEqual(edit?._tag, "edit");
          if (edit?._tag === "edit") {
            assert.strictEqual(edit.kind._tag, "FalseAlarm");
          }
          return fiber;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              receptionLayer(activeVisit, queuedClient(batches, answers)),
              feedbackLayer,
            ),
          ),
        );
        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "sends one wait message and a reminder every 60 s up to 5",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception(
            receptionOpts(Stream.fromIterable([{ guest: true, staff: false, at: 0 }])),
          ).pipe(Effect.forkDetach);

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_001);
          let calls = yield* recorder.calls;
          assert.strictEqual(calls.filter((call) => call._tag === "sendWait").length, 1);

          yield* TestClock.adjust(60_000);
          calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), [60]);

          const expected: Array<number> = [60];
          for (const seconds of [120, 180, 240, 300]) {
            yield* TestClock.adjust(60_000);
            expected.push(seconds);
            calls = yield* recorder.calls;
            assert.deepStrictEqual(reminderSeconds(calls), expected);
          }

          yield* TestClock.adjust(60_000);
          calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), expected);
          return fiber;
        }).pipe(Effect.provide(receptionLayer(activeVisit, blockingClient())));

        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "a tap stops reminders and visit end edits the message",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const batches = yield* Queue.unbounded<ReadonlyArray<TelegramUpdate>>();
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception(receptionOpts(guestHeld)).pipe(Effect.forkDetach);

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_001);
          yield* TestClock.adjust(60_000);
          assert.deepStrictEqual(reminderSeconds(yield* recorder.calls), [60]);

          yield* Queue.offer(batches, [
            callbackUpdate(1, 222222222, "ack:visit-10000", "Other"),
            callbackUpdate(2, mainChatId, "nope"),
            callbackUpdate(3, mainChatId, "ack:visit-10000"),
          ]);
          yield* TestClock.adjust(120_000);

          let calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), [60]);
          const coming = calls.find((call) => call._tag === "edit" && call.kind._tag === "Coming");
          assert(coming !== undefined);
          if (coming?._tag === "edit" && coming.kind._tag === "Coming") {
            assert.strictEqual(coming.kind.name, "Owner");
          }
          let answered = yield* Ref.get(answers);
          assert.strictEqual(answered.length, 1);
          assert.strictEqual(answered[0]?.callback_query_id, "cq-3");
          assert.strictEqual(answered[0]?.text, undefined);

          yield* TestClock.adjust(30_000);
          calls = yield* recorder.calls;
          const left = calls.find((call) => call._tag === "sendEventReply");
          assert(left === undefined);
          assert.deepStrictEqual(reminderSeconds(calls), [60]);

          yield* Queue.offer(batches, [callbackUpdate(4, mainChatId, "ack:visit-10000")]);
          yield* TestClock.adjust(1_000);
          answered = yield* Ref.get(answers);
          assert.strictEqual(answered.length, 2);
          assert.strictEqual(answered[1]?.text, "This visit has ended.");
          calls = yield* recorder.calls;
          assert.strictEqual(
            calls.filter((call) => call._tag === "edit" && call.kind._tag === "Coming").length,
            1,
          );
          return fiber;
        }).pipe(Effect.provide(receptionLayer(activeVisit, queuedClient(batches, answers))));

        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "accepts a tap from a second configured chat and stops reminders",
    () =>
      Effect.gen(function* () {
        const secondChatId = 222222222;
        const activeVisit = yield* Ref.make(Option.none<string>());
        const batches = yield* Queue.unbounded<ReadonlyArray<TelegramUpdate>>();
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const multiChatSettings = {
          ...chatSettings,
          telegramChatIds: [mainChatId, secondChatId],
        } as unknown as Settings;

        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception(
            receptionOpts(Stream.fromIterable([{ guest: true, staff: false, at: 0 }])),
          ).pipe(Effect.forkDetach);

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_001);
          yield* TestClock.adjust(60_000);

          yield* Queue.offer(batches, [
            callbackUpdate(1, secondChatId, "ack:visit-10000", "Hotel"),
          ]);
          yield* TestClock.adjust(120_000);

          const calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), [60]);
          const coming = calls.find((call) => call._tag === "edit" && call.kind._tag === "Coming");
          assert(coming !== undefined);
          if (coming?._tag === "edit" && coming.kind._tag === "Coming") {
            assert.strictEqual(coming.kind.name, "Hotel");
          }
          return fiber;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.fresh(NotifierTestLive),
              AlertPhotoConfirmPassLive,
              VisitStateStoreMemory,
              visitGateTestLayer,
              ReviewNoop,
              Layer.succeed(ActiveVisit, activeVisit),
              Layer.succeed(SettingsConfig, multiChatSettings),
              UpdatesLive.pipe(
                Layer.provide(Layer.succeed(TelegramClient, queuedClient(batches, answers))),
                Layer.provide(Layer.succeed(SettingsConfig, multiChatSettings)),
                Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
                Layer.provide(ReviewNoop),
              ),
            ),
          ),
        );

        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "resumes a saved visit after a restart: no new first alert, same alert for later messages",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "reception-restart-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const path = join(dir, "visit-state.json");
        // The service stopped at 95 s. The alert of visit-10000 went out, with 1 reminder.
        const before = yield* makeVisitStateStore(path);
        yield* before.setTelegramMessages([{ messageId: 4242, hasPhoto: false }]);
        yield* before.saveState({
          _tag: "Waiting",
          visitId: "visit-10000",
          startedAt: 10_000,
          lastGuestSeenAt: 95_000,
          remindersSent: 1,
          acknowledged: false,
          firstAlertSent: true,
          firstAlertAt: 10_000,
          cameraStale: false,
          reminderNotBefore: undefined,
        });
        yield* TestClock.adjust(100_000);

        // The guest is still there at the restart and leaves at 200 s.
        const occupancy = Stream.concat(
          Stream.make({ guest: true, staff: false, at: 100_000 }),
          Stream.fromEffect(
            Effect.as(Effect.sleep(Duration.millis(100_000)), {
              guest: false,
              staff: false,
              at: 200_000,
            }),
          ),
        );
        const activeVisit = yield* Ref.make(Option.none<string>());
        const restoredMessages: Array<unknown> = [];
        // Load from the file. Later saves stay in memory: real file I/O does not follow TestClock.
        const after = { ...(yield* makeVisitStateStore(path)), saveState: () => Effect.void };
        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const notifier = yield* Notifier;
          const recording = Layer.succeed(Notifier, {
            ...notifier,
            restoreVisitMessage: (visitId, message) =>
              Effect.sync(() => restoredMessages.push([visitId, message.messageId])),
          });
          const fiber = yield* runReception(receptionOpts(occupancy)).pipe(
            Effect.provide(recording),
            Effect.forkDetach,
          );
          yield* Effect.yieldNow;
          assert.deepStrictEqual(yield* Ref.get(activeVisit), Option.some("visit-10000"));
          yield* TestClock.adjust(120_000);
          const calls = yield* recorder.calls;
          assert.deepStrictEqual(
            calls.map((call) => [call._tag, call.visit.visitId]),
            [
              ["sendReminder", "visit-10000"],
              ["sendReminder", "visit-10000"],
              ["sendEventReply", "visit-10000"],
            ],
          );
          return fiber;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.fresh(NotifierTestLive),
              VisitNotifyGateLive.pipe(Layer.provideMerge(Layer.succeed(VisitStateStore, after))),
              updatesLayer(activeVisit, blockingClient()),
              Layer.succeed(SettingsConfig, chatSettings),
            ),
          ),
        );
        yield* Fiber.interrupt(fiber);
        assert.deepStrictEqual(restoredMessages, [["visit-10000", 4242]]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect("closes a served visit when the guest leaves, with no guest-left message", () =>
    Effect.gen(function* () {
      const activeVisit = yield* Ref.make(Option.none<string>());
      const occupancy = Stream.concat(
        Stream.fromIterable([{ guest: true, staff: false, at: 0 }]),
        Stream.fromEffect(
          Effect.sleep(Duration.millis(20_000)).pipe(
            Effect.map(() => ({ guest: true, staff: true, at: 20_000 })),
          ),
        ),
      ).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.sleep(Duration.millis(10_000)).pipe(
              Effect.map(() => ({ guest: false, staff: false, at: 30_000 })),
            ),
          ),
        ),
      );
      const fiber = yield* Effect.gen(function* () {
        const recorder = yield* NotifierTestRecorder;
        const fiber = yield* runReception(receptionOpts(occupancy)).pipe(Effect.forkDetach);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_001);
        assert.deepStrictEqual(yield* Ref.get(activeVisit), Option.some("visit-10000"));
        yield* TestClock.adjust(10_000);
        yield* TestClock.adjust(10_000);
        const replies = (yield* recorder.calls).flatMap((call) =>
          call._tag === "sendEventReply" ? [call.text] : [],
        );
        assert.deepStrictEqual(replies, ["Receptionist came at 00:00:20, guest waited 10 s."]);
        assert.deepStrictEqual(yield* Ref.get(activeVisit), Option.none());
        return fiber;
      }).pipe(
        Effect.provide(
          Layer.merge(
            receptionLayer(activeVisit, blockingClient()),
            Layer.succeed(SettingsConfig, { ...chatSettings, tz: "UTC" }),
          ),
        ),
      );

      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("does not send a reminder after the guest leaves", () =>
    Effect.gen(function* () {
      const activeVisit = yield* Ref.make(Option.none<string>());
      const fiber = yield* Effect.gen(function* () {
        const recorder = yield* NotifierTestRecorder;
        const fiber = yield* runReception(receptionOpts(guestAt(60_000))).pipe(Effect.forkDetach);

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_001);
        yield* TestClock.adjust(60_000);
        yield* TestClock.adjust(60_000);
        const calls = yield* recorder.calls;
        assert.deepStrictEqual(reminderSeconds(calls), []);
        const left = calls.find((call) => call._tag === "sendEventReply");
        assert(left !== undefined);
        return fiber;
      }).pipe(Effect.provide(receptionLayer(activeVisit, blockingClient())));

      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect(
    "keeps later reminders and occupancy when one telegram call fails",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const calls = yield* Ref.make<ReadonlyArray<RecordedNotifierCall>>([]);
        const failOnce = yield* Ref.make(true);
        const logs: Array<string> = [];

        const flaky: NotifierService = {
          restoreVisitMessage: () => Effect.void,
          sendWait: (visit) =>
            Ref.update(calls, (items) => [...items, { _tag: "sendWait", visit } as const]).pipe(
              Effect.as({ messageId: 1001, hasPhoto: false }),
            ),
          sendReminder: (visit, reminderIndex, waitedSeconds) =>
            Effect.gen(function* () {
              const fail = yield* Ref.getAndSet(failOnce, false);
              if (fail) {
                return yield* Effect.fail(
                  new TelegramError({
                    method: "editMessageText",
                    status: 500,
                    description: "Temporary error",
                  }),
                );
              }
              yield* Ref.update(calls, (items) => [
                ...items,
                { _tag: "sendReminder", visit, reminderIndex, waitedSeconds } as const,
              ]);
            }),
          sendEventReply: (visit, text) =>
            Ref.update(calls, (items) => [
              ...items,
              { _tag: "sendEventReply", visit, text } as const,
            ]).pipe(Effect.asVoid),
          edit: (visit, kind) =>
            Ref.update(calls, (items) => [...items, { _tag: "edit", visit, kind } as const]).pipe(
              Effect.asVoid,
            ),
        };

        const fiber = yield* Effect.gen(function* () {
          const fiber = yield* runReception(receptionOpts(guestAt(200_000))).pipe(
            Effect.forkDetach,
          );

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_001);
          yield* TestClock.adjust(60_000);
          yield* TestClock.adjust(60_000);

          let seen = yield* Ref.get(calls);
          assert(seen.some((call) => call._tag === "sendWait"));
          assert.deepStrictEqual(reminderSeconds(seen), [120]);

          // The guest leaves at 200 s. "Guest left" follows after the gone time.
          yield* TestClock.adjust(90_000);
          seen = yield* Ref.get(calls);
          assert(seen.some((call) => call._tag === "sendEventReply"));

          return fiber;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(Notifier, flaky),
              AlertPhotoConfirmPassLive,
              VisitStateStoreMemory,
              visitGateTestLayer,
              updatesLayer(activeVisit, blockingClient()),
              Layer.succeed(SettingsConfig, chatSettings),
            ),
          ),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(textOf(options.message));
              }),
            ]),
          ),
        );

        yield* Fiber.interrupt(fiber);
        assert.strictEqual(
          logs.some((line) => line.includes("editMessageText") && line.includes("Temporary error")),
          true,
        );
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "drops a queued reminder after the visit has started to end",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const releaseWait = yield* Deferred.make<void>();
        const calls = yield* Ref.make<ReadonlyArray<RecordedNotifierCall>>([]);
        const record = (call: RecordedNotifierCall) =>
          Ref.update(calls, (items) => [...items, call]).pipe(Effect.asVoid);
        const notifier: NotifierService = {
          restoreVisitMessage: () => Effect.void,
          sendWait: (visit) =>
            Deferred.await(releaseWait).pipe(
              Effect.andThen(record({ _tag: "sendWait", visit })),
              Effect.as({ messageId: 1001, hasPhoto: false }),
            ),
          sendReminder: (visit, reminderIndex, waitedSeconds) =>
            record({ _tag: "sendReminder", visit, reminderIndex, waitedSeconds }),
          sendEventReply: (visit, text) => record({ _tag: "sendEventReply", visit, text }),
          edit: (visit, kind) => record({ _tag: "edit", visit, kind }),
        };

        const fiber = yield* runReception(receptionOpts(guestAt(65_000))).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(Notifier, notifier),
              Layer.fresh(VisitStateStoreMemory),
              Layer.fresh(visitGateTestLayer),
              updatesLayer(activeVisit, blockingClient()),
              Layer.succeed(SettingsConfig, chatSettings),
            ),
          ),
          Effect.forkDetach,
        );

        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_001);
        yield* Deferred.succeed(releaseWait, undefined);
        yield* Effect.yieldNow;

        let seen = yield* Ref.get(calls);
        assert.strictEqual(
          seen.some((call) => call._tag === "sendWait"),
          true,
        );
        assert.deepStrictEqual(reminderSeconds(seen), []);

        // Guest leaves at 65 s while a reminder is due at 70 s. No reminder after the gap starts.
        yield* TestClock.adjust(54_999);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(10_000);
        seen = yield* Ref.get(calls);
        assert.deepStrictEqual(reminderSeconds(seen), []);
        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "edits the wait message once when no frame arrives and does not catch up a reminder",
    () =>
      Effect.gen(function* () {
        const activeVisit = yield* Ref.make(Option.none<string>());
        const status = yield* Ref.make<FrameStreamStatus>({
          status: "failing",
          lastFrameAt: 0,
          lastError: undefined,
        });
        const fiber = yield* Effect.gen(function* () {
          const recorder = yield* NotifierTestRecorder;
          const fiber = yield* runReception(
            receptionOpts(
              Stream.fromIterable([{ guest: true, staff: false, at: 0 }]),
              cameraStatusStream(status, 30_000),
            ),
          ).pipe(Effect.forkDetach);

          yield* Effect.yieldNow;
          yield* TestClock.adjust(10_001);
          let calls = yield* recorder.calls;
          assert.strictEqual(calls.filter((call) => call._tag === "sendWait").length, 1);
          assert.deepStrictEqual(reminderSeconds(calls), []);

          yield* TestClock.adjust(19_000);
          calls = yield* recorder.calls;
          assert.strictEqual(
            calls.filter((call) => call._tag === "edit" && call.kind._tag === "CameraUnavailable")
              .length,
            0,
          );

          yield* TestClock.adjust(1_000);
          yield* TestClock.adjust(60_000);
          yield* TestClock.adjust(60_000);
          calls = yield* recorder.calls;
          const cameraEdits = calls.filter(
            (call) => call._tag === "edit" && call.kind._tag === "CameraUnavailable",
          );
          assert.strictEqual(cameraEdits.length, 1);
          const cameraEdit = cameraEdits[0];
          if (cameraEdit?._tag === "edit") {
            assert.strictEqual(editMessageText(cameraEdit.kind, "UTC"), "Camera not available.");
          }
          assert.deepStrictEqual(reminderSeconds(calls), []);

          const now = yield* Clock.currentTimeMillis;
          yield* Ref.set(status, { status: "ok", lastFrameAt: now, lastError: undefined });
          yield* TestClock.adjust(20_000);
          calls = yield* recorder.calls;
          assert.deepStrictEqual(reminderSeconds(calls), []);
          assert.strictEqual(
            calls.filter((call) => call._tag === "edit" && call.kind._tag === "CameraUnavailable")
              .length,
            1,
          );
          return fiber;
        }).pipe(Effect.provide(receptionLayer(activeVisit, blockingClient())));

        yield* Fiber.interrupt(fiber);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
