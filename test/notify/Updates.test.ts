import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Logger, Option, Ref, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import {
  TelegramClient,
  TelegramError,
  type TelegramClientService,
  type TelegramUpdate,
} from "../../src/notify/TelegramClient.ts";
import { Review, ReviewNoop } from "../../src/notify/Review.ts";
import { alertFalseData, reviewOkData } from "../../src/notify/reviewCallbackData.ts";
import { ActiveVisit, Updates, UpdatesLive } from "../../src/notify/Updates.ts";

const callbackUpdate = (
  updateId: number,
  chatId: number,
  data: string,
  fromName = "owner",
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

const mainChatId = 111111111;

const testSettings = {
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

const recordAnswer =
  (
    answers: Ref.Ref<ReadonlyArray<Record<string, unknown>>>,
  ): TelegramClientService["answerCallbackQuery"] =>
  (input) =>
    Ref.update(answers, (items) => [
      ...items,
      {
        callback_query_id: input.callbackQueryId,
        ...(input.text === undefined ? {} : { text: input.text }),
      },
    ]).pipe(Effect.asVoid);

const scriptedClient = (
  scripts: Ref.Ref<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>,
  onIdle: (offset: number | undefined) => Effect.Effect<void>,
  answer: TelegramClientService["answerCallbackQuery"],
): TelegramClientService => {
  const index = { current: 0 };
  return {
    sendMessage: () => Effect.succeed({ messageId: 1 }),
    sendPhoto: () => Effect.succeed({ messageId: 1 }),
    sendReply: () => Effect.void,
    editMessageText: () => Effect.void,
    editMessageCaption: () => Effect.void,
    editMessageReplyMarkup: () => Effect.void,
    answerCallbackQuery: answer,
    getUpdates: (input) =>
      Effect.gen(function* () {
        const list = yield* Ref.get(scripts);
        const next = list[index.current];
        index.current += 1;
        if (next !== undefined) {
          return next;
        }
        yield* onIdle(input.offset);
        return yield* Effect.never;
      }),
  };
};

const updatesLayer = (
  client: TelegramClientService,
  activeVisit: Ref.Ref<Option.Option<string>>,
  review: Layer.Layer<Review> = ReviewNoop,
) =>
  UpdatesLive.pipe(
    Layer.provide(Layer.succeed(TelegramClient, client)),
    Layer.provide(Layer.succeed(SettingsConfig, testSettings)),
    Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
    Layer.provide(review),
  );

describe("Updates", () => {
  it.effect(
    "answers review and alert taps from the chat, routes them, and ignores other chats",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [
            callbackUpdate(1, 222222222, reviewOkData("1000"), "other"),
            callbackUpdate(2, 222222222, alertFalseData("visit-1"), "other"),
            callbackUpdate(3, mainChatId, reviewOkData("1000")),
            callbackUpdate(4, mainChatId, alertFalseData("visit-1")),
          ],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const routed = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );
        const review = Layer.succeed(Review, {
          consider: () => Effect.void,
          registerAlertFrame: () => Effect.void,
          handleCallback: (query) => Ref.update(routed, (items) => [...items, query.data]),
        });

        yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          yield* Deferred.await(idleOffset);
        }).pipe(
          Effect.provide(updatesLayer(client, yield* Ref.make(Option.none<string>()), review)),
        );

        assert.deepStrictEqual(yield* Ref.get(routed), [reviewOkData("1000")]);
        assert.deepStrictEqual(
          (yield* Ref.get(answers)).map((answer) => answer.callback_query_id),
          ["cq-3", "cq-4"],
        );
      }),
  );

  it.effect(
    "emits a valid tap, ignores other chats and bad data, and keeps offset",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [
            callbackUpdate(1, 222222222, "ack:visit-1", "other"),
            callbackUpdate(2, mainChatId, "bad"),
            callbackUpdate(3, mainChatId, "ack:"),
            callbackUpdate(4, mainChatId, "ack:visit-1"),
          ],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );

        const taps = yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          const collected = yield* updates.taps.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          const offset = yield* Deferred.await(idleOffset);
          assert.strictEqual(offset, 5);
          return yield* Fiber.join(collected);
        }).pipe(Effect.provide(updatesLayer(client, activeVisit)));

        assert.deepStrictEqual(taps, [{ visitId: "visit-1", from: "owner", action: "coming" }]);
        const answered = yield* Ref.get(answers);
        assert.strictEqual(answered.length, 1);
        assert.strictEqual(answered[0]?.callback_query_id, "cq-4");
        assert.strictEqual(answered[0]?.text, undefined);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "answers ended text for a tap on another visit and does not emit it",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [
            callbackUpdate(1, mainChatId, "ack:visit-old"),
            callbackUpdate(2, mainChatId, "ack:visit-unknown"),
          ],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const seen = yield* Ref.make(0);
        const activeVisit = yield* Ref.make(Option.some("visit-new"));
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );

        yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.taps.pipe(
            Stream.runForEach(() => Ref.update(seen, (count) => count + 1)),
            Effect.forkChild,
          );
          yield* updates.run.pipe(Effect.forkChild);
          yield* Deferred.await(idleOffset);
        }).pipe(Effect.provide(updatesLayer(client, activeVisit)));

        const answered = yield* Ref.get(answers);
        assert.strictEqual(answered.length, 2);
        assert.strictEqual(answered[0]?.text, "This visit has ended.");
        assert.strictEqual(answered[1]?.text, "This visit has ended.");
        assert.strictEqual(yield* Ref.get(seen), 0);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "keeps a tap when answerCallbackQuery fails",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [callbackUpdate(8, mainChatId, "ack:visit-1")],
        ]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const logs: Array<string> = [];
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          () =>
            Effect.fail(
              new TelegramError({
                method: "answerCallbackQuery",
                status: 500,
                description: "Temporary error",
              }),
            ),
        );

        const taps = yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          const collected = yield* updates.taps.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(idleOffset);
          return yield* Fiber.join(collected);
        }).pipe(
          Effect.provide(updatesLayer(client, activeVisit)),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(textOf(options.message));
              }),
            ]),
          ),
        );

        assert.deepStrictEqual(taps, [{ visitId: "visit-1", from: "owner", action: "coming" }]);
        assert.strictEqual(
          logs.some(
            (line) => line.includes("answerCallbackQuery") && line.includes("Temporary error"),
          ),
          true,
        );
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "logs a getUpdates failure and reads the next poll",
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const logs: Array<string> = [];
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const client: TelegramClientService = {
          sendMessage: () => Effect.succeed({ messageId: 1 }),
          sendPhoto: () => Effect.succeed({ messageId: 1 }),
          sendReply: () => Effect.void,
          editMessageText: () => Effect.void,
          editMessageCaption: () => Effect.void,
          editMessageReplyMarkup: () => Effect.void,
          answerCallbackQuery: () => Effect.void,
          getUpdates: () =>
            Effect.gen(function* () {
              const n = yield* Ref.updateAndGet(calls, (current) => current + 1);
              if (n === 1) {
                return yield* Effect.fail(
                  new TelegramError({
                    method: "getUpdates",
                    status: 500,
                    description: "Down",
                  }),
                );
              }
              if (n === 2) {
                return [callbackUpdate(4, mainChatId, "ack:visit-1")];
              }
              return yield* Effect.never;
            }),
        };

        const taps = yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          const collected = yield* updates.taps.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust(1_000);
          return yield* Fiber.join(collected);
        }).pipe(
          Effect.provide(updatesLayer(client, activeVisit)),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(textOf(options.message));
              }),
            ]),
          ),
        );

        assert.deepStrictEqual(taps, [{ visitId: "visit-1", from: "owner", action: "coming" }]);
        assert.strictEqual(
          logs.some((line) => line.includes("getUpdates") && line.includes("Down")),
          true,
        );
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "accepts a tap from a second configured chat",
    () =>
      Effect.gen(function* () {
        const secondChatId = 222222222;
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [callbackUpdate(5, secondChatId, "ack:visit-1", "Hotel")],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const multiSettings = {
          telegramChatIds: [mainChatId, secondChatId],
        } as unknown as Settings;
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );

        const taps = yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          const collected = yield* updates.taps.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(idleOffset);
          return yield* Fiber.join(collected);
        }).pipe(
          Effect.provide(
            UpdatesLive.pipe(
              Layer.provide(Layer.succeed(TelegramClient, client)),
              Layer.provide(Layer.succeed(SettingsConfig, multiSettings)),
              Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
              Layer.provide(ReviewNoop),
            ),
          ),
        );

        assert.deepStrictEqual(taps, [{ visitId: "visit-1", from: "Hotel", action: "coming" }]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "logs telegram_unknown_chat for an ack tap from a chat outside the alert list",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [callbackUpdate(6, 333333333, "ack:visit-1", "Other")],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const seen = yield* Ref.make(0);
        const logs: Array<unknown> = [];
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );

        yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.taps.pipe(
            Stream.runForEach(() => Ref.update(seen, (count) => count + 1)),
            Effect.forkChild,
          );
          yield* updates.run.pipe(Effect.forkChild);
          yield* Deferred.await(idleOffset);
        }).pipe(
          Effect.provide(updatesLayer(client, activeVisit)),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(options.message);
              }),
            ]),
          ),
        );

        assert.strictEqual(yield* Ref.get(seen), 0);
        assert.strictEqual((yield* Ref.get(answers)).length, 0);
        assert.deepStrictEqual(logs, [
          [{ event: "telegram_unknown_chat", chatId: 333333333, firstName: "Other" }],
        ]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "accepts ack and alert feedback taps only in alert chats, review taps only in review chats",
    () =>
      Effect.gen(function* () {
        const reviewChatId = 111111111;
        const alertOnlyChatId = 222222222;
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [
            callbackUpdate(1, reviewChatId, reviewOkData("1000")),
            callbackUpdate(2, alertOnlyChatId, reviewOkData("1001")),
            callbackUpdate(3, reviewChatId, "ack:visit-1"),
            callbackUpdate(4, reviewChatId, alertFalseData("visit-1")),
            callbackUpdate(5, alertOnlyChatId, alertFalseData("visit-1")),
            callbackUpdate(6, alertOnlyChatId, "ack:visit-1"),
          ],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const routed = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
        const logs: Array<unknown> = [];
        const idleOffset = yield* Deferred.make<number | undefined>();
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const splitSettings = {
          telegramChatIds: [reviewChatId, alertOnlyChatId],
          telegramAlertChatIds: [alertOnlyChatId],
          telegramReviewChatIds: [reviewChatId],
        } as unknown as Settings;
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );
        const review = Layer.succeed(Review, {
          consider: () => Effect.void,
          registerAlertFrame: () => Effect.void,
          handleCallback: (query) => Ref.update(routed, (items) => [...items, query.data]),
        });

        const taps = yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          const collected = yield* updates.taps.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(idleOffset);
          return yield* Fiber.join(collected);
        }).pipe(
          Effect.provide(
            UpdatesLive.pipe(
              Layer.provide(Layer.succeed(TelegramClient, client)),
              Layer.provide(Layer.succeed(SettingsConfig, splitSettings)),
              Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
              Layer.provide(review),
            ),
          ),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(options.message);
              }),
            ]),
          ),
        );

        assert.deepStrictEqual(yield* Ref.get(routed), [reviewOkData("1000")]);
        assert.deepStrictEqual(taps, [
          { visitId: "visit-1", from: "owner", action: "false_alert" },
        ]);
        assert.deepStrictEqual(logs, [
          [{ event: "telegram_unknown_chat", chatId: alertOnlyChatId, firstName: "owner" }],
          [{ event: "telegram_unknown_chat", chatId: reviewChatId, firstName: "owner" }],
          [{ event: "telegram_unknown_chat", chatId: reviewChatId, firstName: "owner" }],
        ]);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "logs one telegram_unknown_chat line for a message from an unknown chat only",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [
            { updateId: 7, message: { chatId: 333333333, firstName: "Scout" } },
            { updateId: 8, message: { chatId: mainChatId, firstName: "Owner" } },
            { updateId: 9, message: { chatId: -444 } },
          ],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const idleOffset = yield* Deferred.make<number | undefined>();
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const logs: Array<unknown> = [];
        const client = scriptedClient(
          scripts,
          (offset) => Deferred.succeed(idleOffset, offset).pipe(Effect.asVoid),
          recordAnswer(answers),
        );

        yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          yield* Deferred.await(idleOffset);
        }).pipe(
          Effect.provide(updatesLayer(client, activeVisit)),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(options.message);
              }),
            ]),
          ),
        );

        assert.deepStrictEqual(logs, [
          [{ event: "telegram_unknown_chat", chatId: 333333333, firstName: "Scout" }],
          [{ event: "telegram_unknown_chat", chatId: -444, firstName: undefined }],
        ]);
        assert.strictEqual(yield* Deferred.await(idleOffset), 10);
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
