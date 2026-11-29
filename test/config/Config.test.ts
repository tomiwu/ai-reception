import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import {
  ConfigError,
  ConfigLive,
  loadSettings,
  PREFIX,
  SettingsConfig,
} from "../../src/config/Config.js";

const validEnv = {
  [`${PREFIX}_DAHUA_URL`]: "http://192.0.2.10",
  [`${PREFIX}_DAHUA_USER`]: "service",
  [`${PREFIX}_DAHUA_PASSWORD`]: "example-password",
  [`${PREFIX}_TELEGRAM_BOT_TOKEN`]: "123456:example-token",
  [`${PREFIX}_TELEGRAM_CHAT_ID`]: "111111111",
} as const;

const secretPassword = "example-password";
const secretToken = "123456:example-token";

const withEnv = <A, E, R>(
  env: { readonly [key: string]: string },
  use: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = new Map<string, string | undefined>();
      for (const [key, value] of Object.entries(env)) {
        previous.set(key, process.env[key]);
        process.env[key] = value;
      }
      return previous;
    }),
    () => use,
    (previous) =>
      Effect.sync(() => {
        for (const [key, value] of previous) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      }),
  );

const expectNoSecret = (text: string): void => {
  expect(text).not.toContain(secretPassword);
  expect(text).not.toContain(secretToken);
};

describe("loadSettings", () => {
  it.effect("applies defaults when optional keys are missing", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.dahuaUrl.href).toBe("http://192.0.2.10/");
          expect(settings.dahuaUser).toBe("service");
          expect(settings.dahuaCodes).toBe(
            "StayDetection,WanderDetection,QueueStayDetection,CrossRegionDetection,SmartMotionHuman",
          );
          expect(settings.dahuaChannel).toBe(0);
          expect(settings.detectionMode).toBe("edge");
          expect(settings.waitSeconds).toBe(10);
          expect(settings.emptySeconds).toBe(15);
          expect(settings.reminderSeconds).toBe(60);
          expect(settings.maxReminders).toBe(5);
          expect(settings.telegramChatId).toBe(111111111);
          expect(settings.tz).toBe("Europe/Warsaw");
          expect(settings.httpPort).toBe(8080);
          expect(settings.logLevel).toBe("info");
        }),
      ),
    ),
  );

  it.effect("reads explicit values, including a negative chat id", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_DAHUA_URL`]: "https://192.0.2.10/cgi",
      [`${PREFIX}_DAHUA_CODES`]: "StayDetection",
      [`${PREFIX}_DAHUA_CHANNEL`]: "0",
      [`${PREFIX}_DETECTION_MODE`]: "fallback",
      [`${PREFIX}_WAIT_SECONDS`]: "12",
      [`${PREFIX}_EMPTY_SECONDS`]: "20",
      [`${PREFIX}_REMINDER_SECONDS`]: "30",
      [`${PREFIX}_MAX_REMINDERS`]: "3",
      [`${PREFIX}_TELEGRAM_CHAT_ID`]: "-100",
      [`${PREFIX}_TZ`]: "UTC",
      [`${PREFIX}_HTTP_PORT`]: "65535",
      [`${PREFIX}_LOG_LEVEL`]: "warning",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.dahuaUrl.href).toBe("https://192.0.2.10/cgi");
          expect(settings.dahuaCodes).toBe("StayDetection");
          expect(settings.dahuaChannel).toBe(0);
          expect(settings.detectionMode).toBe("fallback");
          expect(settings.waitSeconds).toBe(12);
          expect(settings.emptySeconds).toBe(20);
          expect(settings.reminderSeconds).toBe(30);
          expect(settings.maxReminders).toBe(3);
          expect(settings.telegramChatId).toBe(-100);
          expect(settings.tz).toBe("UTC");
          expect(settings.httpPort).toBe(65535);
          expect(settings.logLevel).toBe("warning");
        }),
      ),
    ),
  );

  it.effect("fails with one ConfigError listing every missing required key", () =>
    loadSettings({}).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([
            `${PREFIX}_DAHUA_PASSWORD`,
            `${PREFIX}_DAHUA_URL`,
            `${PREFIX}_DAHUA_USER`,
            `${PREFIX}_TELEGRAM_BOT_TOKEN`,
            `${PREFIX}_TELEGRAM_CHAT_ID`,
          ]);
          expect(err.message).toBe(`Invalid settings: ${err.keys.join(", ")}`);
          expectNoSecret(err.message);
        }),
      ),
    ),
  );

  it.effect("rejects a time zone that is not an IANA name", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_TZ`]: "Not/AZone",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_TZ`]);
          expectNoSecret(err.message);
          expectNoSecret(String(err));
        }),
      ),
    ),
  );

  it.effect("reports a bad number key", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_WAIT_SECONDS`]: "not-a-number",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_WAIT_SECONDS`]);
          expectNoSecret(err.message);
        }),
      ),
    ),
  );

  it.effect("reports a bad URL key", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_DAHUA_URL`]: "not-a-url",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_DAHUA_URL`]);
          expect(err.message).not.toContain("not-a-url");
          expectNoSecret(err.message);
          expectNoSecret(JSON.stringify(err));
        }),
      ),
    ),
  );

  it.effect("lists every bad key in one ConfigError and hides secret values", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_DAHUA_URL`]: "http://user:example-password@192.0.2.10",
      [`${PREFIX}_DAHUA_USER`]: "",
      [`${PREFIX}_DAHUA_PASSWORD`]: "",
      [`${PREFIX}_DAHUA_CODES`]: "",
      [`${PREFIX}_DAHUA_CHANNEL`]: "",
      [`${PREFIX}_DETECTION_MODE`]: "EDGE",
      [`${PREFIX}_WAIT_SECONDS`]: "0x10",
      [`${PREFIX}_EMPTY_SECONDS`]: "1e2",
      [`${PREFIX}_REMINDER_SECONDS`]: "0",
      [`${PREFIX}_MAX_REMINDERS`]: "-3",
      [`${PREFIX}_TELEGRAM_BOT_TOKEN`]: "",
      [`${PREFIX}_TELEGRAM_CHAT_ID`]: "",
      [`${PREFIX}_HTTP_PORT`]: "70000",
      [`${PREFIX}_LOG_LEVEL`]: "warn",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([
            `${PREFIX}_DAHUA_CHANNEL`,
            `${PREFIX}_DAHUA_CODES`,
            `${PREFIX}_DAHUA_PASSWORD`,
            `${PREFIX}_DAHUA_URL`,
            `${PREFIX}_DAHUA_USER`,
            `${PREFIX}_DETECTION_MODE`,
            `${PREFIX}_EMPTY_SECONDS`,
            `${PREFIX}_HTTP_PORT`,
            `${PREFIX}_LOG_LEVEL`,
            `${PREFIX}_MAX_REMINDERS`,
            `${PREFIX}_REMINDER_SECONDS`,
            `${PREFIX}_TELEGRAM_BOT_TOKEN`,
            `${PREFIX}_TELEGRAM_CHAT_ID`,
            `${PREFIX}_WAIT_SECONDS`,
          ]);
          expect(err.message).toBe(`Invalid settings: ${err.keys.join(", ")}`);
          expectNoSecret(err.message);
          expectNoSecret(String(err));
          expectNoSecret(JSON.stringify(err));
        }),
      ),
    ),
  );

  it.effect("wraps secrets in Redacted and hides them in string and JSON output", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(Redacted.isRedacted(settings.dahuaPassword)).toBe(true);
          expect(Redacted.isRedacted(settings.telegramBotToken)).toBe(true);
          expect(Redacted.value(settings.dahuaPassword)).toBe(secretPassword);
          expect(Redacted.value(settings.telegramBotToken)).toBe(secretToken);
          expect(String(settings.dahuaPassword)).not.toContain(secretPassword);
          expect(String(settings.telegramBotToken)).not.toContain(secretToken);
          expectNoSecret(String(settings));
          expectNoSecret(JSON.stringify(settings));
        }),
      ),
    ),
  );

  it.effect("reads process.env when the layer runs", () =>
    withEnv(
      validEnv,
      SettingsConfig.pipe(
        Effect.provide(ConfigLive),
        Effect.tap((settings) =>
          Effect.sync(() => {
            expect(settings.dahuaUser).toBe("service");
            expect(settings.httpPort).toBe(8080);
            expect(Redacted.value(settings.dahuaPassword)).toBe(secretPassword);
            expectNoSecret(JSON.stringify(settings));
          }),
        ),
      ),
    ),
  );
});
