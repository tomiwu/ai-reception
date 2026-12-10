import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import { LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import { Notifier, NotifierLive } from "../../src/notify/Notifier.ts";
import { makeTelegramClientLayer } from "../../src/notify/TelegramClient.ts";
import { NotifierTestLive, NotifierTestRecorder } from "../../src/notify/NotifierTest.ts";
import { startFakeTelegramServer } from "./fakeTelegramServer.ts";

const testSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  waitSeconds: 10,
  visitGoneSeconds: 180,
  visitReopenCooldownSeconds: 120,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make("123456:example-token"),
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
  telegramSnapshot: "off",
};

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const notifierSupportLayers = Layer.merge(
  FrameSourceTest([{ jpeg: tinyJpeg, at: 0 }]),
  LatestFrameLive,
);

const visit = { visitId: "visit-1", startedAtMillis: Date.UTC(2026, 10, 29, 11, 3, 5) };

describe("Notifier", () => {
  it.effect("sendWait sends button text and stores message id for edits", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      fake.setScripts([
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 100 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 101 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 102 } } },
      ]);
      const settingsLayer = Layer.succeed(SettingsConfig, testSettings);
      const layers = NotifierLive.pipe(
        Layer.provide(
          makeTelegramClientLayer(fake.baseUrl).pipe(
            Layer.provide(settingsLayer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provide(settingsLayer),
        Layer.provide(notifierSupportLayers),
      );
      yield* Effect.gen(function* () {
        const notifier = yield* Notifier;
        yield* notifier.sendWait(visit, undefined);
        yield* notifier.sendReminder(visit, 2, 130);
        yield* notifier.sendEventReply(visit, "Receptionist came at 11:04:10, guest waited 45 s.");
      }).pipe(Effect.provide(layers));
      const first = JSON.parse(fake.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(first.chat_id).toBe(111111111);
      expect(first.text).toBe("Guest waiting at the reception (since 11:03:05).");
      expect(first.reply_markup).toEqual({
        inline_keyboard: [
          [
            { text: "I am coming", callback_data: "ack:visit-1" },
            { text: "False alarm", callback_data: "alt:visit-1:no" },
          ],
        ],
      });
      expect(fake.requests[1]?.method).toBe("sendMessage");
      const reminder = JSON.parse(fake.requests[1]?.body ?? "{}") as Record<string, unknown>;
      expect(reminder.chat_id).toBe(111111111);
      expect(reminder.text).toBe("Reminder 2/5: guest still waiting (2 min 10 s).");
      const markup = reminder.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> };
      expect(markup.inline_keyboard[0]?.[0]?.text).toBe("I am coming");
      const reply = JSON.parse(fake.requests[2]?.body ?? "{}") as Record<string, unknown>;
      expect(reply.chat_id).toBe(111111111);
      expect(reply.reply_to_message_id).toBe(100);
      expect(reply.text).toBe("Receptionist came at 11:04:10, guest waited 45 s.");
      yield* Effect.promise(() => fake.close());
    }),
  );

  it.effect("sendWait, sendReminder and edit go to every configured chat", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      const twoChats: Settings = { ...testSettings, telegramChatIds: [111111111, 222222222] };
      const settingsLayer = Layer.succeed(SettingsConfig, twoChats);
      const layers = NotifierLive.pipe(
        Layer.provide(
          makeTelegramClientLayer(fake.baseUrl).pipe(
            Layer.provide(settingsLayer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provide(settingsLayer),
        Layer.provide(notifierSupportLayers),
      );
      fake.setScripts([
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 10 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 20 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 30 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 40 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 50 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 60 } } },
      ]);
      yield* Effect.gen(function* () {
        const notifier = yield* Notifier;
        yield* notifier.sendWait(visit, undefined);
        yield* notifier.sendReminder(visit, 1, 70);
        yield* notifier.sendEventReply(visit, "Guest left at 11:04:10 after 70 s, nobody came.");
      }).pipe(Effect.provide(layers));
      const sends = fake.requests
        .filter((request) => request.method === "sendMessage")
        .map((request) => JSON.parse(request.body ?? "{}") as Record<string, unknown>);
      expect(sends).toHaveLength(6);
      expect(sends.map((body) => body.chat_id).sort()).toEqual([
        111111111, 111111111, 111111111, 222222222, 222222222, 222222222,
      ]);
      const replies = sends.filter((body) => body.reply_to_message_id !== undefined);
      expect(replies).toHaveLength(2);
      expect(replies.map((body) => body.chat_id).sort()).toEqual([111111111, 222222222]);
      yield* Effect.promise(() => fake.close());
    }),
  );

  it.effect("sendWait uses alert chat ids when alert and review lists differ", () =>
    Effect.gen(function* () {
      const fake = yield* Effect.promise(() => startFakeTelegramServer());
      const split: Settings = {
        ...testSettings,
        telegramChatIds: [111111111],
        telegramAlertChatIds: [111111111, 222222222],
        telegramReviewChatIds: [111111111],
      };
      fake.setScripts([
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 10 } } },
        { kind: "json", status: 200, body: { ok: true, result: { message_id: 20 } } },
      ]);
      const settingsLayer = Layer.succeed(SettingsConfig, split);
      const layers = NotifierLive.pipe(
        Layer.provide(
          makeTelegramClientLayer(fake.baseUrl).pipe(
            Layer.provide(settingsLayer),
            Layer.provide(FetchHttpClient.layer),
          ),
        ),
        Layer.provide(settingsLayer),
        Layer.provide(notifierSupportLayers),
      );
      yield* Effect.gen(function* () {
        const notifier = yield* Notifier;
        yield* notifier.sendWait(visit, undefined);
      }).pipe(Effect.provide(layers));
      const sends = fake.requests
        .filter((request) => request.method === "sendMessage")
        .map((request) => JSON.parse(request.body ?? "{}") as Record<string, unknown>);
      expect(sends.map((body) => body.chat_id).sort()).toEqual([111111111, 222222222]);
      yield* Effect.promise(() => fake.close());
    }),
  );

  it.effect("NotifierTestLive records calls", () =>
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const recorder = yield* NotifierTestRecorder;
      yield* notifier.sendWait(visit, undefined);
      yield* notifier.sendReminder(visit, 1, 70);
      const calls = yield* recorder.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0]?._tag).toBe("sendWait");
      expect(calls[1]?._tag).toBe("sendReminder");
    }).pipe(Effect.provide(NotifierTestLive)),
  );
});
