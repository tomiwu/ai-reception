import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient } from "effect/http";
import { type Settings, SettingsConfig } from "../../src/config/Config.js";
import {
  makeTelegramClientLayer,
  TelegramClient,
  TelegramError,
} from "../../src/notify/TelegramClient.js";
import { type FakeTelegramScript, startFakeTelegramServer } from "./fakeTelegramServer.js";

const secretToken = "123456:example-token";

const testSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaCodes:
    "StayDetection,WanderDetection,QueueStayDetection,CrossRegionDetection,SmartMotionHuman",
  dahuaChannel: 0,
  detectionMode: "edge",
  waitSeconds: 10,
  emptySeconds: 15,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make(secretToken),
  telegramChatId: 111111111,
  tz: "UTC",
  httpPort: 8080,
  logLevel: "info",
};

const expectNoToken = (text: string): void => {
  expect(text).not.toContain(secretToken);
};

const settingsLayer = Layer.succeed(SettingsConfig, testSettings);

const telegramLayer = (baseUrl: string) =>
  makeTelegramClientLayer(baseUrl).pipe(
    Layer.provide(settingsLayer),
    Layer.provide(FetchHttpClient.layer),
  );

describe("TelegramClient", () => {
  it.effect("calls sendMessage with chat id, text and inline keyboard", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      fake.setScripts([
        {
          kind: "json",
          status: 200,
          body: { ok: true, result: { message_id: 42 } },
        },
      ]);
      const message = yield* Effect.gen(function* () {
        const client = yield* TelegramClient;
        return yield* client.sendMessage({
          text: "Guest waiting at the reception (since 11:03:05).",
          replyMarkup: {
            inline_keyboard: [[{ text: "I am coming", callback_data: "ack:visit-1" }]],
          },
        });
      }).pipe(Effect.provide(telegramLayer(fake.baseUrl)));
      expect(message.messageId).toBe(42);
      const request = fake.requests[0];
      expect(request?.method).toBe("sendMessage");
      const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
      expect(body.chat_id).toBe(111111111);
      expect(body.text).toBe("Guest waiting at the reception (since 11:03:05).");
      expect(body.reply_markup).toEqual({
        inline_keyboard: [[{ text: "I am coming", callback_data: "ack:visit-1" }]],
      });
      yield* Effect.promise(() => fake.close());
    }),
  );

  it.effect("supports editMessageText, answerCallbackQuery and getUpdates", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      fake.setScripts([
        { kind: "json", status: 200, body: { ok: true, result: true } },
        { kind: "json", status: 200, body: { ok: true, result: true } },
        {
          kind: "json",
          status: 200,
          body: { ok: true, result: [{ update_id: 9, callback_query: { id: "cq1" } }] },
        },
      ]);
      const updates = yield* Effect.gen(function* () {
        const client = yield* TelegramClient;
        yield* client.editMessageText({ messageId: 42, text: "Serving." });
        yield* client.answerCallbackQuery({ callbackQueryId: "cq1" });
        return yield* client.getUpdates({ offset: 10 });
      }).pipe(Effect.provide(telegramLayer(fake.baseUrl)));
      expect(updates).toEqual([{ updateId: 9 }]);
      const getUpdatesBody = JSON.parse(fake.requests[2]?.body ?? "{}") as Record<string, unknown>;
      expect(getUpdatesBody.timeout).toBe(30);
      expect(getUpdatesBody.offset).toBe(10);
      expect(getUpdatesBody.allowed_updates).toEqual(["callback_query"]);
      yield* Effect.promise(() => fake.close());
    }),
  );

  it.effect("uses TestClock for Effect.sleep", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.sleep("2 seconds").pipe(Effect.as(1), Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      const value = yield* Fiber.join(fiber);
      expect(value).toBe(1);
    }),
  );

  it.effect(
    "retries HTTP 429 using retry_after",
    () =>
      Effect.gen(function* () {
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        fake.setScripts([
          {
            kind: "json",
            status: 429,
            body: {
              ok: false,
              error_code: 429,
              description: "Too Many Requests",
              parameters: { retry_after: 0 },
            },
          },
          {
            kind: "json",
            status: 200,
            body: { ok: true, result: { message_id: 7 } },
          },
        ]);
        const message = yield* Effect.gen(function* () {
          const client = yield* TelegramClient;
          return yield* client.sendMessage({ text: "Hi" });
        }).pipe(Effect.provide(telegramLayer(fake.baseUrl)));
        expect(message.messageId).toBe(7);
        expect(fake.requests).toHaveLength(2);
        yield* Effect.promise(() => fake.close());
      }),
    { timeout: 10_000 },
  );

  it.live(
    "retries HTTP 500 up to five attempts",
    () =>
      Effect.gen(function* () {
        const fake = yield* Effect.promise(() => startFakeTelegramServer());
        const errors: Array<FakeTelegramScript> = Array.from({ length: 4 }, () => ({
          kind: "json",
          status: 500,
          body: { ok: false, error_code: 500, description: "Server error" },
        }));
        fake.setScripts([
          ...errors,
          {
            kind: "json",
            status: 200,
            body: { ok: true, result: { message_id: 3 } },
          },
        ]);
        const message = yield* Effect.gen(function* () {
          const client = yield* TelegramClient;
          return yield* client.sendMessage({ text: "Hi" });
        }).pipe(Effect.provide(telegramLayer(fake.baseUrl)));
        expect(message.messageId).toBe(3);
        expect(fake.requests).toHaveLength(5);
        yield* Effect.promise(() => fake.close());
      }),
    { timeout: 30_000 },
  );

  it.effect("does not retry HTTP 400", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      fake.setScripts([
        {
          kind: "json",
          status: 400,
          body: { ok: false, error_code: 400, description: "Bad request" },
        },
      ]);
      const error = yield* Effect.gen(function* () {
        const client = yield* TelegramClient;
        return yield* client.sendMessage({ text: "Hi" });
      }).pipe(Effect.provide(telegramLayer(fake.baseUrl)), Effect.flip);
      expect(TelegramError.is(error)).toBe(true);
      if (TelegramError.is(error)) {
        expect(error.status).toBe(400);
        expectNoToken(error.description);
        expectNoToken(String(error));
      }
      expect(fake.requests).toHaveLength(1);
      yield* Effect.promise(() => fake.close());
    }),
  );

  it.effect("keeps bot token out of TelegramError text", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      fake.setScripts([
        {
          kind: "json",
          status: 400,
          body: { ok: false, error_code: 400, description: "Bad request" },
        },
      ]);
      const error = yield* Effect.gen(function* () {
        const client = yield* TelegramClient;
        return yield* client.sendMessage({ text: "Hi" });
      }).pipe(Effect.provide(telegramLayer(fake.baseUrl)), Effect.flip);
      expect(TelegramError.is(error)).toBe(true);
      if (TelegramError.is(error)) {
        expectNoToken(error.description);
        expectNoToken(`${error.method}:${error.status}`);
      }
      yield* Effect.promise(() => fake.close());
    }),
  );
});
