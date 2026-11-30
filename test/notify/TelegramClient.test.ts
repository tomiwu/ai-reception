import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Logger, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import {
  makeTelegramClientLayer,
  TelegramClient,
  TelegramError,
} from "../../src/notify/TelegramClient.ts";
import { type FakeTelegramServer, startFakeTelegramServer } from "./fakeTelegramServer.ts";

const secretToken = "123456:example-token";

const testSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  waitSeconds: 10,
  emptySeconds: 15,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make(secretToken),
  telegramChatIds: [111111111],
  tz: "UTC",
  httpPort: 8080,
  logLevel: "info",
  guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
  cropMaxSide: 512,
  geminiApiKey: Redacted.make("example-gemini-key"),
  geminiModel: "gemini-flash-lite-latest",
  geminiBaseUrl: new URL("https://generativelanguage.googleapis.com"),
  llmTimeoutSeconds: 15,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
};

const expectNoToken = (text: string): void => {
  expect(text).not.toContain(secretToken);
  expect(text).not.toContain(encodeURIComponent(secretToken));
};

const settingsLayer = Layer.succeed(SettingsConfig, testSettings);

const telegramLayer = (baseUrl: string) =>
  makeTelegramClientLayer(baseUrl).pipe(
    Layer.provide(settingsLayer),
    Layer.provide(FetchHttpClient.layer),
  );

const withFake = <A, E, R>(use: (fake: FakeTelegramServer) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => startFakeTelegramServer()),
    use,
    (fake) => Effect.promise(() => fake.close()),
  );

const sendText = (baseUrl: string, text: string) =>
  Effect.gen(function* () {
    const client = yield* TelegramClient;
    return yield* client.sendMessage({ text });
  }).pipe(Effect.provide(telegramLayer(baseUrl)));

const backoff = ["1 second", "2 seconds", "4 seconds", "8 seconds"] as const;

const sleepCount = (clock: object): number => {
  const value: unknown = Reflect.get(clock, "sleeps");
  return Array.isArray(value) ? value.length : 0;
};

const waitForRetrySleep = (fake: FakeTelegramServer, requestCount: number) =>
  TestClock.testClockWith((clock) =>
    TestClock.withLive(
      Effect.gen(function* () {
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          if (fake.requests.length >= requestCount && sleepCount(clock) > 0) {
            return;
          }
          yield* Effect.sleep("2 millis");
        }
        return yield* Effect.fail(
          new Error(`No retry sleep after ${String(fake.requests.length)} requests`),
        );
      }),
    ),
  );

const advanceBackoff = (fake: FakeTelegramServer) =>
  Effect.gen(function* () {
    for (let attempt = 1; attempt <= backoff.length; attempt++) {
      yield* waitForRetrySleep(fake, attempt);
      yield* TestClock.adjust(backoff[attempt - 1] ?? "1 second");
    }
  });

const serverError = {
  kind: "json" as const,
  status: 500,
  body: { ok: false, error_code: 500, description: "Server error" },
};

describe("TelegramClient", () => {
  it.effect("calls sendMessage with the configured chat id, text and inline keyboard", () =>
    withFake((fake) =>
      Effect.gen(function* () {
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
        expect(request?.url).toContain(`/bot${secretToken}/sendMessage`);
        const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
        expect(body.chat_id).toBe(111111111);
        expect(body.text).toBe("Guest waiting at the reception (since 11:03:05).");
        expect(body.reply_markup).toEqual({
          inline_keyboard: [[{ text: "I am coming", callback_data: "ack:visit-1" }]],
        });
      }),
    ),
  );

  it.effect("calls editMessageText, answerCallbackQuery and getUpdates", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: {
              ok: true,
              result: {
                message_id: 42,
                chat: { id: 111111111, type: "private" },
                date: 1,
                text: "Serving.",
              },
            },
          },
          { kind: "json", status: 200, body: { ok: true, result: true } },
          {
            kind: "json",
            status: 200,
            body: {
              ok: true,
              result: [
                {
                  update_id: 9,
                  callback_query: {
                    id: "cq1",
                    data: "ack:visit-1",
                    chat_instance: "instance",
                    from: { id: 1, is_bot: false, first_name: "Owner" },
                    message: {
                      message_id: 42,
                      date: 1,
                      text: "wait",
                      chat: { id: 111111111, type: "private" },
                    },
                  },
                },
                { update_id: 10 },
              ],
            },
          },
        ]);
        const updates = yield* Effect.gen(function* () {
          const client = yield* TelegramClient;
          yield* client.editMessageText({ messageId: 42, text: "Serving." });
          yield* client.answerCallbackQuery({ callbackQueryId: "cq1" });
          return yield* client.getUpdates({ offset: 10 });
        }).pipe(Effect.provide(telegramLayer(fake.baseUrl)));
        expect(updates).toEqual([
          {
            updateId: 9,
            callbackQuery: {
              id: "cq1",
              data: "ack:visit-1",
              chatId: 111111111,
              messageId: 42,
              fromName: "Owner",
            },
          },
          { updateId: 10 },
        ]);
        const edit = JSON.parse(fake.requests[0]?.body ?? "{}") as Record<string, unknown>;
        expect(fake.requests[0]?.method).toBe("editMessageText");
        expect(edit.chat_id).toBe(111111111);
        expect(edit.message_id).toBe(42);
        expect(edit.text).toBe("Serving.");
        const answer = JSON.parse(fake.requests[1]?.body ?? "{}") as Record<string, unknown>;
        expect(fake.requests[1]?.method).toBe("answerCallbackQuery");
        expect(answer.callback_query_id).toBe("cq1");
        expect(answer.chat_id).toBeUndefined();
        const getUpdatesBody = JSON.parse(fake.requests[2]?.body ?? "{}") as Record<
          string,
          unknown
        >;
        expect(getUpdatesBody.timeout).toBe(30);
        expect(getUpdatesBody.offset).toBe(10);
        expect(getUpdatesBody.allowed_updates).toEqual(["callback_query", "message"]);
      }),
    ),
  );

  it.effect(
    "waits retry_after seconds on HTTP 429",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([
            {
              kind: "json",
              status: 429,
              body: {
                ok: false,
                error_code: 429,
                description: "Too Many Requests",
                parameters: { retry_after: 3 },
              },
            },
            {
              kind: "json",
              status: 200,
              body: { ok: true, result: { message_id: 7 } },
            },
          ]);
          const fiber = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.forkChild);
          yield* waitForRetrySleep(fake, 1);
          expect(fake.requests).toHaveLength(1);
          yield* TestClock.adjust("2 seconds");
          expect(fake.requests).toHaveLength(1);
          yield* TestClock.adjust("1 second");
          const message = yield* Fiber.join(fiber);
          expect(message.messageId).toBe(7);
          expect(fake.requests).toHaveLength(2);
        }),
      ),
    { timeout: 10_000 },
  );

  it.effect(
    "retries HTTP 500 with exponential backoff",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([
            serverError,
            serverError,
            serverError,
            serverError,
            {
              kind: "json",
              status: 200,
              body: { ok: true, result: { message_id: 3 } },
            },
          ]);
          const fiber = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.forkChild);
          yield* advanceBackoff(fake);
          const message = yield* Fiber.join(fiber);
          expect(message.messageId).toBe(3);
          expect(fake.requests).toHaveLength(5);
        }),
      ),
    { timeout: 10_000 },
  );

  it.effect(
    "stops after five HTTP 500 responses",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([serverError, serverError, serverError, serverError, serverError]);
          const fiber = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.forkChild);
          yield* advanceBackoff(fake);
          const error = yield* Fiber.join(fiber).pipe(Effect.flip);
          expect(TelegramError.is(error)).toBe(true);
          if (TelegramError.is(error)) {
            expect(error.method).toBe("sendMessage");
            expect(error.status).toBe(500);
            expect(error.description).toBe("Server error");
            expectNoToken(String(error));
          }
          expect(fake.requests).toHaveLength(5);
        }),
      ),
    { timeout: 10_000 },
  );

  it.effect(
    "retries a network error and keeps the token out of the error",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([
            { kind: "close" },
            { kind: "close" },
            { kind: "close" },
            { kind: "close" },
            { kind: "close" },
          ]);
          const fiber = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.forkChild);
          yield* advanceBackoff(fake);
          const error = yield* Fiber.join(fiber).pipe(Effect.flip);
          expect(TelegramError.is(error)).toBe(true);
          if (TelegramError.is(error)) {
            expect(error.status).toBe(0);
            expect(error.description).toBe("Network error");
            expectNoToken(error.description);
            expectNoToken(String(error));
            expectNoToken(JSON.stringify(error));
          }
          expect(fake.requests).toHaveLength(5);
          expect(fake.requests[0]?.url).toContain(secretToken);
        }),
      ),
    { timeout: 10_000 },
  );

  it.effect("does not retry HTTP 400", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 400,
            body: { ok: false, error_code: 400, description: "Bad request" },
          },
        ]);
        const error = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.flip);
        expect(TelegramError.is(error)).toBe(true);
        if (TelegramError.is(error)) {
          expect(error.status).toBe(400);
          expect(error.description).toBe("Bad request");
          expectNoToken(error.description);
          expectNoToken(String(error));
        }
        expect(fake.requests).toHaveLength(1);
      }),
    ),
  );

  it.effect("keeps the bot token out of TelegramError text", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 400,
            body: {
              ok: false,
              error_code: 400,
              description: `Bad request for bot${secretToken} and ${encodeURIComponent(secretToken)}`,
            },
          },
        ]);
        const error = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.flip);
        expect(TelegramError.is(error)).toBe(true);
        if (TelegramError.is(error)) {
          expect(error.description).toBe("Bad request for botredacted and redacted");
          expectNoToken(error.description);
          expectNoToken(String(error));
          expectNoToken(JSON.stringify(error));
          expect(error.description).not.toContain(fake.requests[0]?.url ?? secretToken);
        }
        expect(fake.requests[0]?.url).toContain(`/bot${secretToken}/`);
      }),
    ),
  );

  it.effect("redacts the token in an error body that is not a Telegram error", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 400,
            body: { detail: `failed for ${secretToken}` },
          },
        ]);
        const error = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.flip);
        expect(TelegramError.is(error)).toBe(true);
        if (TelegramError.is(error)) {
          expectNoToken(error.description);
          expectNoToken(JSON.stringify(error));
        }
        expect(fake.requests).toHaveLength(1);
      }),
    ),
  );

  it.effect("sends sendMessage to every configured chat and edits each copy", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const twoChatSettings = { ...testSettings, telegramChatIds: [111111111, 222222222] };
        const layer = makeTelegramClientLayer(fake.baseUrl).pipe(
          Layer.provide(Layer.succeed(SettingsConfig, twoChatSettings)),
          Layer.provide(FetchHttpClient.layer),
        );
        fake.setScripts([
          { kind: "json", status: 200, body: { ok: true, result: { message_id: 10 } } },
          { kind: "json", status: 200, body: { ok: true, result: { message_id: 20 } } },
          { kind: "json", status: 200, body: { ok: true, result: { message_id: 10 } } },
          { kind: "json", status: 200, body: { ok: true, result: { message_id: 20 } } },
        ]);
        const message = yield* Effect.gen(function* () {
          const client = yield* TelegramClient;
          const sent = yield* client.sendMessage({ text: "Wait." });
          yield* client.editMessageText({ messageId: sent.messageId, text: "Serving." });
          return sent;
        }).pipe(Effect.provide(layer));
        expect(message.messageId).toBe(10);
        const bodies = fake.requests.map(
          (request) => JSON.parse(request.body ?? "{}") as Record<string, unknown>,
        );
        expect(bodies[0]?.chat_id).toBe(111111111);
        expect(bodies[1]?.chat_id).toBe(222222222);
        expect(bodies[2]?.chat_id).toBe(111111111);
        expect(bodies[2]?.message_id).toBe(10);
        expect(bodies[3]?.chat_id).toBe(222222222);
        expect(bodies[3]?.message_id).toBe(20);
      }),
    ),
  );

  it.effect("logs one failure in a secondary chat and still sends to the main chat", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const twoChatSettings = { ...testSettings, telegramChatIds: [111111111, 222222222] };
        const layer = makeTelegramClientLayer(fake.baseUrl).pipe(
          Layer.provide(Layer.succeed(SettingsConfig, twoChatSettings)),
          Layer.provide(FetchHttpClient.layer),
        );
        const logs: Array<string> = [];
        fake.setScripts([
          { kind: "json", status: 200, body: { ok: true, result: { message_id: 1 } } },
          {
            kind: "json",
            status: 400,
            body: { ok: false, error_code: 400, description: "Bad chat" },
          },
        ]);
        const message = yield* Effect.gen(function* () {
          const client = yield* TelegramClient;
          return yield* client.sendMessage({ text: "Hi" });
        }).pipe(
          Effect.provide(layer),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(String(options.message));
              }),
            ]),
          ),
        );
        expect(message.messageId).toBe(1);
        expect(fake.requests).toHaveLength(2);
        expect(logs.some((line) => line.includes("sendMessage") && line.includes("Bad chat"))).toBe(
          true,
        );
      }),
    ),
  );

  it.effect("does not retry an invalid success body", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: { ok: true, result: { nope: 1 } },
          },
        ]);
        const error = yield* sendText(fake.baseUrl, "Hi").pipe(Effect.flip);
        expect(TelegramError.is(error)).toBe(true);
        if (TelegramError.is(error)) {
          expect(error.description).toBe("Invalid Telegram API response");
          expectNoToken(String(error));
        }
        expect(fake.requests).toHaveLength(1);
      }),
    ),
  );
});
