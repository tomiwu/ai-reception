import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Redacted, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  ConfigError,
  type Settings,
  SettingsConfig,
  PREFIX,
  loadSettings,
} from "../../src/config/Config.ts";
import { LatestFrame, LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import type { FrameSource } from "../../src/frames/FrameSource.ts";
import { FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import { HttpStatus } from "../../src/frames/FrameSource.ts";
import { Notifier, NotifierLive } from "../../src/notify/Notifier.ts";
import { makeTelegramClientLayer } from "../../src/notify/TelegramClient.ts";
import { startFakeTelegramServer, type FakeTelegramServer } from "./fakeTelegramServer.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01, 0xd9]);

const baseSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  waitSeconds: 10,
  emptySeconds: 15,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatId: 111111111,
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

const visit = { visitId: "visit-1", startedAtMillis: Date.UTC(2026, 10, 29, 11, 3, 5) };

const latestWithFrame = (jpeg: Uint8Array) =>
  Layer.effect(LatestFrame, Ref.make(Option.some({ jpeg, at: 0 })));

const notifierLayers = (
  settings: Settings,
  baseUrl: string,
  frameLayer: Layer.Layer<FrameSource>,
  latestLayer: Layer.Layer<LatestFrame> = LatestFrameLive,
) =>
  NotifierLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        makeTelegramClientLayer(baseUrl).pipe(
          Layer.provide(Layer.succeed(SettingsConfig, settings)),
          Layer.provide(FetchHttpClient.layer),
        ),
        Layer.succeed(SettingsConfig, settings),
        frameLayer,
        latestLayer,
      ),
    ),
  );

const methods = (requests: ReadonlyArray<{ method: string }>): Array<string> =>
  requests.map((request) => request.method);

const sendWaitEffect = (
  fake: FakeTelegramServer,
  settings: Settings,
  frameLayer: Layer.Layer<FrameSource>,
  latest?: Layer.Layer<LatestFrame>,
) =>
  Effect.gen(function* () {
    const notifier = yield* Notifier;
    yield* notifier.sendWait(visit);
  }).pipe(
    Effect.provide(notifierLayers(settings, fake.baseUrl, frameLayer, latest ?? LatestFrameLive)),
    Effect.provide(latest ?? LatestFrameLive),
    Effect.provide(frameLayer),
  );

describe("Telegram wait snapshot", () => {
  it.effect("defaults telegramSnapshot to off", () =>
    loadSettings({
      AI_RECEPTION_DAHUA_URL: "http://192.0.2.10",
      AI_RECEPTION_DAHUA_USER: "service",
      AI_RECEPTION_DAHUA_PASSWORD: "example-password",
      AI_RECEPTION_TELEGRAM_BOT_TOKEN: "123456:example-token",
      AI_RECEPTION_TELEGRAM_CHAT_ID: "111111111",
      AI_RECEPTION_GUEST_ZONE: "rect:0.30,0.55,0.45,0.45",
      AI_RECEPTION_GEMINI_API_KEY: "example-gemini-key",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.telegramSnapshot).toBe("off");
        }),
      ),
    ),
  );

  it.effect(
    "when off, sendWait uses sendMessage only",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startFakeTelegramServer()),
        (fake) =>
          Effect.gen(function* () {
            fake.setScripts([
              { kind: "json", status: 200, body: { ok: true, result: { message_id: 1 } } },
            ]);
            const settings = { ...baseSettings, telegramSnapshot: "off" as const };
            const frames = FrameSourceTest([{ jpeg: tinyJpeg, at: 0 }]);
            yield* sendWaitEffect(fake, settings, frames);
            expect(methods(fake.requests)).toEqual(["sendMessage"]);
          }),
        (fake) => Effect.promise(() => fake.close()),
      ) as unknown as Effect.Effect<
        void,
        import("../../src/notify/TelegramClient.ts").TelegramError,
        import("effect").Scope.Scope
      >,
  );

  it.effect(
    "when on, sendWait uses sendPhoto with multipart body",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startFakeTelegramServer()),
        (fake) =>
          Effect.gen(function* () {
            fake.setScripts([
              { kind: "json", status: 200, body: { ok: true, result: { message_id: 2 } } },
            ]);
            const settings = { ...baseSettings, telegramSnapshot: "on" as const };
            const frames = FrameSourceTest([{ jpeg: tinyJpeg, at: 0 }]);
            yield* sendWaitEffect(fake, settings, frames, latestWithFrame(tinyJpeg));
            expect(methods(fake.requests)).toEqual(["sendPhoto"]);
            expect(fake.requests[0]?.contentType).toContain("multipart/form-data");
            const body = fake.requests[0]?.body ?? "";
            expect(body).toContain('name="photo"');
            expect(body).toContain("Guest waiting at the reception");
          }),
        (fake) => Effect.promise(() => fake.close()),
      ) as unknown as Effect.Effect<
        void,
        import("../../src/notify/TelegramClient.ts").TelegramError,
        import("effect").Scope.Scope
      >,
  );

  it.effect(
    "when on and snapshot fails, sendWait falls back to sendMessage",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startFakeTelegramServer()),
        (fake) =>
          Effect.gen(function* () {
            fake.setScripts([
              {
                kind: "json",
                status: 200,
                body: { ok: false, error_code: 400, description: "Bad photo" },
              },
              { kind: "json", status: 200, body: { ok: true, result: { message_id: 3 } } },
            ]);
            const settings = { ...baseSettings, telegramSnapshot: "on" as const };
            const frames = FrameSourceTest([
              { jpeg: tinyJpeg, at: 0 },
              new HttpStatus({ status: 503 }),
            ]);
            yield* sendWaitEffect(fake, settings, frames);
            expect(methods(fake.requests)).toEqual(["sendPhoto", "sendMessage"]);
            const textBody = JSON.parse(fake.requests[1]?.body ?? "{}") as Record<string, unknown>;
            expect(textBody.text).toBe("Guest waiting at the reception (since 11:03:05).");
          }),
        (fake) => Effect.promise(() => fake.close()),
      ) as unknown as Effect.Effect<
        void,
        import("../../src/notify/TelegramClient.ts").TelegramError,
        import("effect").Scope.Scope
      >,
  );

  it("does not write snapshot bytes via the filesystem", () => {
    for (const file of ["src/notify/Notifier.ts", "src/notify/TelegramClient.ts"] as const) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      expect(text).not.toMatch(/node:fs|writeFile|createWriteStream/);
    }
  });

  it.effect("rejects invalid AI_RECEPTION_SNAPSHOT values", () =>
    loadSettings({
      AI_RECEPTION_DAHUA_URL: "http://192.0.2.10",
      AI_RECEPTION_DAHUA_USER: "service",
      AI_RECEPTION_DAHUA_PASSWORD: "example-password",
      AI_RECEPTION_TELEGRAM_BOT_TOKEN: "123456:example-token",
      AI_RECEPTION_TELEGRAM_CHAT_ID: "111111111",
      AI_RECEPTION_GUEST_ZONE: "rect:0.30,0.55,0.45,0.45",
      AI_RECEPTION_GEMINI_API_KEY: "example-gemini-key",
      [`${PREFIX}_SNAPSHOT`]: "yes",
    }).pipe(
      Effect.flip,
      Effect.tap((error) =>
        Effect.sync(() => {
          expect(ConfigError.is(error)).toBe(true);
          if (ConfigError.is(error)) {
            expect(error.keys).toContain(`${PREFIX}_SNAPSHOT`);
          }
        }),
      ),
    ),
  );
});
