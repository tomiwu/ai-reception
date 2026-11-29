import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { ConfigError, loadSettings, PREFIX } from "../../src/config/Config.js";

const validEnv = {
  [`${PREFIX}_DAHUA_URL`]: "http://192.0.2.10",
  [`${PREFIX}_DAHUA_USER`]: "service",
  [`${PREFIX}_DAHUA_PASSWORD`]: "example-password",
  [`${PREFIX}_TELEGRAM_BOT_TOKEN`]: "123456:example-token",
  [`${PREFIX}_TELEGRAM_CHAT_ID`]: "111111111",
} as const;

describe("loadSettings", () => {
  it.effect("applies defaults when optional keys are missing", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.dahuaCodes).toBe(
            "StayDetection,WanderDetection,QueueStayDetection,CrossRegionDetection,SmartMotionHuman",
          );
          expect(settings.dahuaChannel).toBe(0);
          expect(settings.detectionMode).toBe("edge");
          expect(settings.waitSeconds).toBe(10);
          expect(settings.emptySeconds).toBe(15);
          expect(settings.reminderSeconds).toBe(60);
          expect(settings.maxReminders).toBe(5);
          expect(settings.httpPort).toBe(8080);
          expect(settings.logLevel).toBe("info");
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
          expect(err.keys).toEqual(
            expect.arrayContaining([
              `${PREFIX}_DAHUA_URL`,
              `${PREFIX}_DAHUA_USER`,
              `${PREFIX}_DAHUA_PASSWORD`,
              `${PREFIX}_TELEGRAM_BOT_TOKEN`,
              `${PREFIX}_TELEGRAM_CHAT_ID`,
            ]),
          );
          expect(err.keys.length).toBe(5);
          expect(err.message).not.toContain("example");
          expect(err.message).not.toContain("token");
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
          expect(err.keys).toContain(`${PREFIX}_WAIT_SECONDS`);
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
          expect(err.keys).toContain(`${PREFIX}_DAHUA_URL`);
          expect(err.message).not.toContain("not-a-url");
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
          expect(Redacted.value(settings.dahuaPassword)).toBe("example-password");
          expect(Redacted.value(settings.telegramBotToken)).toBe("123456:example-token");
          const secretPassword = "example-password";
          const secretToken = "123456:example-token";
          expect(String(settings.dahuaPassword)).not.toContain(secretPassword);
          expect(String(settings.telegramBotToken)).not.toContain(secretToken);
          const json = JSON.stringify(settings);
          expect(json).not.toContain(secretPassword);
          expect(json).not.toContain(secretToken);
        }),
      ),
    ),
  );
});
