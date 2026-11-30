import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Ref, type Scope, Stream } from "effect";
import {
  TelegramClient,
  type TelegramClientService,
  type TelegramUpdate,
} from "../../src/notify/TelegramClient.js";
import { type Settings, SettingsConfig } from "../../src/config/Config.js";
import { ActiveVisit, Updates, UpdatesLive } from "../../src/notify/Updates.js";

const callbackUpdate = (updateId: number, chatId: number, data: string): TelegramUpdate => ({
  updateId,
  callbackQuery: {
    id: `cq-${updateId}`,
    data,
    chatId,
    messageId: 1,
    fromName: "owner",
  },
});

const scriptedClient = (
  scripts: Ref.Ref<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>,
  index: Ref.Ref<number>,
  answers: Ref.Ref<ReadonlyArray<Record<string, unknown>>>,
): TelegramClientService => {
  const noop = Effect.void;
  return {
    sendMessage: () => Effect.succeed({ messageId: 1 }),
    editMessageText: () => noop,
    answerCallbackQuery: (input) =>
      Ref.update(answers, (items) => [
        ...items,
        {
          callback_query_id: input.callbackQueryId,
          ...(input.text === undefined ? {} : { text: input.text }),
        },
      ]).pipe(Effect.asVoid),
    getUpdates: () =>
      Effect.gen(function* () {
        const list = yield* Ref.get(scripts);
        const at = yield* Ref.get(index);
        const next = list[at] ?? [];
        yield* Ref.set(index, at + 1);
        return next;
      }),
  };
};

const testSettings = {
  telegramChatId: 111111111,
} as Settings;

describe("Updates", () => {
  it.effect(
    "emits valid taps, answers callbacks, and keeps offset",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [
            callbackUpdate(1, 222222222, "ack:visit-1"),
            callbackUpdate(2, testSettings.telegramChatId, "bad"),
            callbackUpdate(3, testSettings.telegramChatId, "ack:visit-1"),
          ],
          [],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const index = yield* Ref.make(0);
        const activeVisit = yield* Ref.make(Option.some("visit-1"));
        const client = scriptedClient(scripts, index, answers);

        const layers = UpdatesLive.pipe(
          Layer.provide(Layer.succeed(TelegramClient, client)),
          Layer.provide(Layer.succeed(SettingsConfig, testSettings)),
          Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
        );

        const taps = yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          return yield* updates.taps.pipe(Stream.take(1), Stream.runCollect);
        }).pipe(Effect.provide(layers));

        assert.deepStrictEqual(taps, [{ visitId: "visit-1", from: "owner" }]);
        const answered = yield* Ref.get(answers);
        assert.strictEqual(answered.length, 1);
        assert.strictEqual(answered[0]?.callback_query_id, "cq-3");
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );

  it.effect(
    "answers ended text when the visit is not active",
    () =>
      Effect.gen(function* () {
        const scripts = yield* Ref.make<ReadonlyArray<ReadonlyArray<TelegramUpdate>>>([
          [callbackUpdate(1, testSettings.telegramChatId, "ack:visit-old")],
        ]);
        const answers = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const index = yield* Ref.make(0);
        const activeVisit = yield* Ref.make(Option.some("visit-new"));
        const client = scriptedClient(scripts, index, answers);

        const layers = UpdatesLive.pipe(
          Layer.provide(Layer.succeed(TelegramClient, client)),
          Layer.provide(Layer.succeed(SettingsConfig, testSettings)),
          Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
        );

        yield* Effect.gen(function* () {
          const updates = yield* Updates;
          yield* updates.run.pipe(Effect.forkChild);
          yield* Effect.yieldNow;
        }).pipe(Effect.provide(layers));

        const answered = yield* Ref.get(answers);
        assert.strictEqual(answered.length, 1);
        assert.strictEqual(answered[0]?.text, "This visit has ended.");
      }) as unknown as Effect.Effect<void, never, Scope.Scope>,
  );
});
