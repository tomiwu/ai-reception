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
import { makeDahuaSnapshotSource } from "../../src/frames/dahua/DahuaSnapshotSource.ts";
import { LatestFrame, LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import type { FrameSource } from "../../src/frames/FrameSource.ts";
import { Notifier, NotifierLive } from "../../src/notify/Notifier.ts";
import { makeTelegramClientLayer } from "../../src/notify/TelegramClient.ts";
import { startFakeDahua } from "../frames/fakeDahuaServer.ts";
import {
  startFakeTelegramServer,
  type FakeTelegramScript,
  type FakeTelegramServer,
} from "./fakeTelegramServer.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01, 0xd9]);

const baseSettings: Settings = {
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

const visit = { visitId: "visit-1", startedAtMillis: Date.UTC(2026, 10, 29, 11, 3, 5) };

const okMessage = (messageId: number): FakeTelegramScript => ({
  kind: "json",
  status: 200,
  body: { ok: true, result: { message_id: messageId } },
});

const settingsFor = (dahuaUrl: string, telegramSnapshot: "off" | "on"): Settings => ({
  ...baseSettings,
  dahuaUrl: new URL(dahuaUrl),
  telegramSnapshot,
});

const openTelegram = Effect.acquireRelease(
  Effect.promise(() => startFakeTelegramServer()),
  (fake) => Effect.promise(() => fake.close()),
);

const openDahua = (status?: number) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      startFakeDahua({
        password: "example-password",
        user: "service",
        channel: 1,
        jpeg: tinyJpeg,
        ...(status === undefined ? {} : { status }),
      }),
    ),
    (fake) => Effect.promise(() => fake.close()),
  );

const notifierLayer = (
  settings: Settings,
  telegramUrl: string,
  frames: Layer.Layer<FrameSource>,
  latest: Layer.Layer<LatestFrame>,
) => {
  const settingsLayer = Layer.succeed(SettingsConfig, settings);
  return NotifierLive.pipe(
    Layer.provide(
      makeTelegramClientLayer(telegramUrl).pipe(
        Layer.provide(settingsLayer),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
    Layer.provide(settingsLayer),
    Layer.provide(frames),
    Layer.provide(latest),
  );
};

const methods = (fake: FakeTelegramServer): Array<string> =>
  fake.requests.map((request) => request.method);

const containsBytes = (bytes: Uint8Array | undefined, needle: Uint8Array): boolean => {
  if (bytes === undefined || bytes.length < needle.length) {
    return false;
  }
  const source = Buffer.from(bytes);
  return source.includes(Buffer.from(needle));
};

const runWith = (
  snapshot: "off" | "on",
  scripts: ReadonlyArray<FakeTelegramScript>,
  dahuaStatus?: number,
) =>
  Effect.gen(function* () {
    const telegram = yield* openTelegram;
    const dahua = yield* openDahua(dahuaStatus);
    telegram.setScripts(scripts);
    const settings = settingsFor(dahua.baseUrl, snapshot);
    const frames = makeDahuaSnapshotSource().pipe(
      Layer.provide(Layer.succeed(SettingsConfig, settings)),
    );
    const latest = LatestFrameLive;
    const layers = notifierLayer(settings, telegram.baseUrl, frames, latest);
    const notifier = yield* Notifier.pipe(Effect.provide(layers));
    return { telegram, dahua, notifier, latest, layers };
  });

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
      Effect.tap((settings) => Effect.sync(() => expect(settings.telegramSnapshot).toBe("off"))),
    ),
  );

  it.effect("when off, sendWait uses sendMessage and does not call Dahua", () =>
    Effect.gen(function* () {
      const { telegram, dahua, notifier } = yield* runWith("off", [okMessage(1)]);
      yield* notifier.sendWait(visit, undefined);
      expect(methods(telegram)).toEqual(["sendMessage"]);
      expect(dahua.requests).toEqual([]);
      const text = JSON.parse(telegram.requests[0]?.body ?? "{}") as { text?: string };
      expect(text.text).toBe("Guest waiting at the reception (since 11:03:05).");
    }),
  );

  it.effect("when on and no frame is stored, sendWait captures from Dahua and sends a photo", () =>
    Effect.gen(function* () {
      const { telegram, dahua, notifier } = yield* runWith("on", [okMessage(2)]);
      yield* notifier.sendWait(visit, undefined);
      expect(methods(telegram)).toEqual(["sendPhoto"]);
      expect(dahua.requests.some((request) => request.url.includes("/cgi-bin/snapshot.cgi"))).toBe(
        true,
      );
      const photo = telegram.requests[0];
      expect(photo?.contentType).toContain("multipart/form-data");
      expect(photo?.body).toContain('name="photo"');
      expect(photo?.body).toContain('filename="snapshot.jpg"');
      expect(photo?.body).toContain("Guest waiting at the reception");
      expect(photo?.body).toContain("I am coming");
      expect(containsBytes(photo?.bodyBytes, tinyJpeg)).toBe(true);
    }),
  );

  it.effect("when on, sendWait uses the stored frame and does not call Dahua", () =>
    Effect.gen(function* () {
      const { telegram, dahua, layers, latest } = yield* runWith("on", [okMessage(4)]);
      yield* Effect.gen(function* () {
        yield* Ref.set(yield* LatestFrame, Option.some({ jpeg: tinyJpeg, at: 1 }));
        yield* (yield* Notifier).sendWait(visit, undefined);
      }).pipe(Effect.provide(layers), Effect.provide(latest));
      expect(methods(telegram)).toEqual(["sendPhoto"]);
      expect(dahua.requests).toEqual([]);
      expect(containsBytes(telegram.requests[0]?.bodyBytes, tinyJpeg)).toBe(true);
    }),
  );

  it.effect("when the Dahua capture fails, sendWait sends text and no photo", () =>
    Effect.gen(function* () {
      const { telegram, dahua, notifier } = yield* runWith("on", [okMessage(3)], 500);
      yield* notifier.sendWait(visit, undefined);
      expect(methods(telegram)).toEqual(["sendMessage"]);
      expect(dahua.requests.length).toBeGreaterThan(0);
      const text = JSON.parse(telegram.requests[0]?.body ?? "{}") as { text?: string };
      expect(text.text).toBe("Guest waiting at the reception (since 11:03:05).");
    }),
  );

  it.effect("when sendPhoto fails, sendWait sends text and later edits that text", () =>
    Effect.gen(function* () {
      const { telegram, layers, latest } = yield* runWith("on", [
        {
          kind: "json",
          status: 200,
          body: { ok: false, error_code: 400, description: "Bad photo" },
        },
        okMessage(5),
        okMessage(5),
      ]);
      yield* Effect.gen(function* () {
        yield* Ref.set(yield* LatestFrame, Option.some({ jpeg: tinyJpeg, at: 1 }));
        const notifier = yield* Notifier;
        yield* notifier.sendWait(visit, undefined);
        yield* notifier.edit(visit, {
          _tag: "Coming",
          name: "Anna",
          atMillis: Date.UTC(2026, 10, 29, 11, 4, 10),
        });
      }).pipe(Effect.provide(layers), Effect.provide(latest));
      expect(methods(telegram)).toEqual(["sendPhoto", "sendMessage", "editMessageText"]);
      const text = JSON.parse(telegram.requests[1]?.body ?? "{}") as { text?: string };
      expect(text.text).toBe("Guest waiting at the reception (since 11:03:05).");
      const edit = JSON.parse(telegram.requests[2]?.body ?? "{}") as { text?: string };
      expect(edit.text).toBe("Coming: Anna (11:04:10).");
    }),
  );

  it.effect("a reminder stays text and a photo message edit uses the caption", () =>
    Effect.gen(function* () {
      const { telegram, layers, latest } = yield* runWith("on", [
        okMessage(6),
        okMessage(7),
        okMessage(6),
      ]);
      yield* Effect.gen(function* () {
        yield* Ref.set(yield* LatestFrame, Option.some({ jpeg: tinyJpeg, at: 1 }));
        const notifier = yield* Notifier;
        yield* notifier.sendWait(visit, undefined);
        yield* notifier.sendReminder(visit, 1, 70);
        yield* notifier.sendEventReply(visit, "Receptionist came at 11:04:10, guest waited 45 s.");
      }).pipe(Effect.provide(layers), Effect.provide(latest));
      expect(methods(telegram)).toEqual(["sendPhoto", "sendMessage", "sendMessage"]);
      const reminder = JSON.parse(telegram.requests[1]?.body ?? "{}") as { text?: string };
      expect(reminder.text).toBe("Reminder 1/5: guest still waiting (1 min 10 s).");
      expect(telegram.requests[1]?.contentType).toContain("application/json");
      const reply = JSON.parse(telegram.requests[2]?.body ?? "{}") as { text?: string };
      expect(reply.text).toBe("Receptionist came at 11:04:10, guest waited 45 s.");
    }),
  );

  it("does not write snapshot bytes via the filesystem", () => {
    for (const file of [
      "src/notify/Notifier.ts",
      "src/notify/TelegramClient.ts",
      "src/frames/LatestFrame.ts",
      "src/app/framePipeline.ts",
    ] as const) {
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
