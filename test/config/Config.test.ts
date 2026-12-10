import { describe, expect, it } from "@effect/vitest";
import { Effect, Logger, Redacted } from "effect";
import {
  ConfigError,
  ConfigLive,
  loadSettings,
  PREFIX,
  SettingsConfig,
  telegramAlertChats,
  telegramReviewChats,
} from "../../src/config/Config.ts";

const validEnv = {
  [`${PREFIX}_DAHUA_URL`]: "http://192.0.2.10",
  [`${PREFIX}_DAHUA_USER`]: "service",
  [`${PREFIX}_DAHUA_PASSWORD`]: "example-password",
  [`${PREFIX}_TELEGRAM_BOT_TOKEN`]: "123456:example-token",
  [`${PREFIX}_TELEGRAM_CHAT_ID`]: "111111111",
  [`${PREFIX}_GUEST_ZONE`]: "rect:0.30,0.55,0.45,0.45",
  [`${PREFIX}_GEMINI_API_KEY`]: "example-gemini-key",
} as const;

const secretPassword = "example-password";
const secretToken = "123456:example-token";
const secretGeminiKey = "example-gemini-key";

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
  expect(text).not.toContain(secretGeminiKey);
};

describe("loadSettings", () => {
  it.effect("reads the optional client token as a secret with at least 24 characters", () =>
    Effect.gen(function* () {
      const token = "example-bar-api-token-24chars-min";
      expect((yield* loadSettings({ ...validEnv })).clientToken).toBeUndefined();

      const settings = yield* loadSettings({ ...validEnv, [`${PREFIX}_CLIENT_TOKEN`]: token });
      expect(settings.clientToken === undefined ? "" : Redacted.value(settings.clientToken)).toBe(
        token,
      );
      expect(JSON.stringify(settings)).not.toContain(token);
      expect(String(settings)).not.toContain(token);

      const short = "example-short-token";
      const error = yield* Effect.flip(
        loadSettings({ ...validEnv, [`${PREFIX}_CLIENT_TOKEN`]: short }),
      );
      expect(error.keys).toEqual([`${PREFIX}_CLIENT_TOKEN`]);
      expect(JSON.stringify(error)).not.toContain(short);
    }),
  );

  it.effect("reads Decision 1 settings and rejects duplicate question ids", () =>
    Effect.gen(function* () {
      const defaults = yield* loadSettings({ ...validEnv });
      expect(defaults.decision1Model).toBe("gemini-decision-1");
      expect(defaults.decision1MaxCallsPerMinute).toBe(30);
      expect(defaults.decision1MaxCallsPerDay).toBe(10_000);
      expect(defaults.decision1ImageResolution).toBe("medium");
      expect(defaults.decision1Questions).toBeUndefined();

      const question = { id: "waiting_guest", text: "Waiting?", enabled: true, role: "alert_gate" };
      const settings = yield* loadSettings({
        ...validEnv,
        [`${PREFIX}_DECISION1_QUESTIONS_JSON`]: JSON.stringify([question]),
      });
      expect(settings.decision1Questions).toEqual([question]);

      for (const questions of [[question, question], [{ ...question, id: "bad id" }]]) {
        const error = yield* Effect.flip(
          loadSettings({
            ...validEnv,
            [`${PREFIX}_DECISION1_QUESTIONS_JSON`]: JSON.stringify(questions),
          }),
        );
        expect(error.keys).toEqual([`${PREFIX}_DECISION1_QUESTIONS_JSON`]);
      }
    }),
  );

  it.effect("ignores the replaced EMPTY_SECONDS key and logs one warning", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const settings = yield* loadSettings({ ...validEnv, [`${PREFIX}_EMPTY_SECONDS`]: "15" }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make<unknown, void>((options) => {
              warnings.push(`${options.logLevel} ${JSON.stringify(options.message)}`);
            }),
          ]),
        ),
      );
      expect(settings.visitGoneSeconds).toBe(180);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Warn");
      expect(warnings[0]).toContain(`${PREFIX}_EMPTY_SECONDS`);
      expect(warnings[0]).toContain(`${PREFIX}_VISIT_GONE_SECONDS`);
    }),
  );

  it.effect("applies defaults when optional keys are missing", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.dahuaUrl.href).toBe("http://192.0.2.10/");
          expect(settings.dahuaUser).toBe("service");
          expect(settings.dahuaChannel).toBe(1);
          expect(settings.frameSeconds).toBe(2);
          expect(settings.snapshotTimeoutSeconds).toBe(10);
          expect(settings.waitSeconds).toBe(10);
          expect(settings.visitGoneSeconds).toBe(180);
          expect(settings.visitReopenCooldownSeconds).toBe(120);
          expect(settings.reminderSeconds).toBe(60);
          expect(settings.maxReminders).toBe(5);
          expect(settings.cameraStaleSeconds).toBe(30);
          expect(settings.telegramChatIds).toEqual([111111111]);
          expect(settings.tz).toBe("Europe/Warsaw");
          expect(settings.httpPort).toBe(8080);
          expect(settings.logLevel).toBe("info");
          expect(settings.guestZone).toEqual({
            _tag: "Rect",
            x: 0.3,
            y: 0.55,
            w: 0.45,
            h: 0.45,
          });
          expect(settings.staffZone).toBeUndefined();
          expect(settings.cropMaxSide).toBe(512);
          expect(settings.geminiModel).toBe("gemini-3.5-flash-lite");
          expect(settings.geminiThinkingLevel).toBe("MINIMAL");
          expect(settings.geminiBaseUrl?.href).toBe("https://generativelanguage.googleapis.com/");
          expect(settings.llmTimeoutSeconds).toBe(15);
          expect(settings.motionThreshold).toBe(6);
          expect(settings.maxLabelAgeSeconds).toBe(60);
          expect(settings.llmMaxCallsPerMinute).toBe(12);
          expect(settings.occupiedFrames).toBe(2);
          expect(settings.emptyFrames).toBe(2);
          expect(settings.minConfidence).toBe(0.5);
          expect(settings.dataDir).toBe("./data");
          expect(settings.labelStore).toBe("all");
          expect(settings.labelStoreDays).toBe(30);
          expect(settings.frameStoreDays).toBe(7);
          expect(settings.dataMaxGb).toBe(20);
          expect(settings.telegramSnapshot).toBe("off");
          expect(settings.telegramReview).toBe("off");
          expect(settings.reviewMaxPerHour).toBe(6);
          expect(settings.reviewLowConfidence).toBe(0.7);
          expect(settings.reviewSamplePerDay).toBe(4);
        }),
      ),
    ),
  );

  it.effect("reads the Telegram review settings, and 0 samples per day turns sampling off", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_TELEGRAM_REVIEW`]: "on",
      [`${PREFIX}_REVIEW_MAX_PER_HOUR`]: "3",
      [`${PREFIX}_REVIEW_LOW_CONFIDENCE`]: "0.55",
      [`${PREFIX}_REVIEW_SAMPLE_PER_DAY`]: "0",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.telegramReview).toBe("on");
          expect(settings.reviewMaxPerHour).toBe(3);
          expect(settings.reviewLowConfidence).toBe(0.55);
          expect(settings.reviewSamplePerDay).toBe(0);
        }),
      ),
    ),
  );

  it.effect("rejects bad Telegram review settings", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_TELEGRAM_REVIEW`]: "yes",
      [`${PREFIX}_REVIEW_MAX_PER_HOUR`]: "0",
      [`${PREFIX}_REVIEW_LOW_CONFIDENCE`]: "1.5",
      [`${PREFIX}_REVIEW_SAMPLE_PER_DAY`]: "-1",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err) ? err.keys : []).toEqual([
            `${PREFIX}_REVIEW_LOW_CONFIDENCE`,
            `${PREFIX}_REVIEW_MAX_PER_HOUR`,
            `${PREFIX}_REVIEW_SAMPLE_PER_DAY`,
            `${PREFIX}_TELEGRAM_REVIEW`,
          ]);
        }),
      ),
    ),
  );

  it.effect("reads a comma-separated list of Telegram chat ids", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_TELEGRAM_CHAT_ID`]: "111111111,222222222",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.telegramChatIds).toEqual([111111111, 222222222]);
        }),
      ),
    ),
  );

  it.effect("falls back alert and review lists to TELEGRAM_CHAT_ID", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(telegramAlertChats(settings)).toEqual([111111111]);
          expect(telegramReviewChats(settings)).toEqual([111111111]);
        }),
      ),
    ),
  );

  it.effect("reads separate alert and review chat lists", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_TELEGRAM_ALERT_CHAT_IDS`]: "111111111,222222222",
      [`${PREFIX}_TELEGRAM_REVIEW_CHAT_IDS`]: "333333333",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(telegramAlertChats(settings)).toEqual([111111111, 222222222]);
          expect(telegramReviewChats(settings)).toEqual([333333333]);
        }),
      ),
    ),
  );

  it.effect("trims spaces and skips empty parts in the Telegram chat id list", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_TELEGRAM_CHAT_ID`]: " 111111111 , ,-222222222,",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.telegramChatIds).toEqual([111111111, -222222222]);
        }),
      ),
    ),
  );

  for (const value of [",", " , ", "111111111,abc", "111111111;222222222"]) {
    it.effect(`rejects the Telegram chat id list "${value}"`, () =>
      loadSettings({ ...validEnv, [`${PREFIX}_TELEGRAM_CHAT_ID`]: value }).pipe(
        Effect.flip,
        Effect.tap((err) =>
          Effect.sync(() => {
            expect(ConfigError.is(err) ? err.keys : []).toEqual([`${PREFIX}_TELEGRAM_CHAT_ID`]);
          }),
        ),
      ),
    );
  }

  it.effect("reads explicit values, including a negative chat id", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_DAHUA_URL`]: "https://192.0.2.10/cgi",
      [`${PREFIX}_DAHUA_CHANNEL`]: "2",
      [`${PREFIX}_FRAME_SECONDS`]: "3",
      [`${PREFIX}_SNAPSHOT_TIMEOUT_SECONDS`]: "8",
      [`${PREFIX}_WAIT_SECONDS`]: "12",
      [`${PREFIX}_VISIT_GONE_SECONDS`]: "20",
      [`${PREFIX}_VISIT_REOPEN_COOLDOWN_SECONDS`]: "90",
      [`${PREFIX}_REMINDER_SECONDS`]: "30",
      [`${PREFIX}_MAX_REMINDERS`]: "3",
      [`${PREFIX}_TELEGRAM_CHAT_ID`]: "-100",
      [`${PREFIX}_TZ`]: "UTC",
      [`${PREFIX}_HTTP_PORT`]: "65535",
      [`${PREFIX}_LOG_LEVEL`]: "warning",
      [`${PREFIX}_GEMINI_MODEL`]: "gemini-test-model",
      [`${PREFIX}_GEMINI_BASE_URL`]: "http://192.0.2.20/gemini",
      [`${PREFIX}_LLM_TIMEOUT_SECONDS`]: "9",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.dahuaUrl.href).toBe("https://192.0.2.10/cgi");
          expect(settings.dahuaChannel).toBe(2);
          expect(settings.frameSeconds).toBe(3);
          expect(settings.snapshotTimeoutSeconds).toBe(8);
          expect(settings.waitSeconds).toBe(12);
          expect(settings.visitGoneSeconds).toBe(20);
          expect(settings.visitReopenCooldownSeconds).toBe(90);
          expect(settings.reminderSeconds).toBe(30);
          expect(settings.maxReminders).toBe(3);
          expect(settings.telegramChatIds).toEqual([-100]);
          expect(settings.tz).toBe("UTC");
          expect(settings.httpPort).toBe(65535);
          expect(settings.logLevel).toBe("warning");
          expect(settings.geminiModel).toBe("gemini-test-model");
          expect(settings.geminiBaseUrl?.href).toBe("http://192.0.2.20/gemini");
          expect(settings.llmTimeoutSeconds).toBe(9);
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
            `${PREFIX}_GEMINI_API_KEY`,
            `${PREFIX}_GUEST_ZONE`,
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

  it.effect("gives the person detector defaults and reads its keys", () =>
    Effect.gen(function* () {
      const defaults = yield* loadSettings(validEnv);
      expect(defaults.motionGate).toBe("off");
      expect(defaults.personInputSize).toBe(640);
      expect(defaults.personOnnxThreads).toBe(2);
      expect(defaults.personStaffCropMargin).toBe(0.05);
      expect(defaults.personMinConfidence).toBe(0.5);
      expect(defaults.staffMinConfidence).toBe(0.2);
      expect(defaults.llmSampleSeconds).toBe(900);

      const settings = yield* loadSettings({
        ...validEnv,
        [`${PREFIX}_MOTION_GATE`]: "on",
        [`${PREFIX}_PERSON_INPUT_SIZE`]: "416",
        [`${PREFIX}_PERSON_ONNX_THREADS`]: "1",
        [`${PREFIX}_PERSON_STAFF_CROP_MARGIN`]: "0.1",
        [`${PREFIX}_LLM_SAMPLE_SECONDS`]: "600",
      });
      expect(settings.motionGate).toBe("on");
      expect(settings.personInputSize).toBe(416);
      expect(settings.personOnnxThreads).toBe(1);
      expect(settings.personStaffCropMargin).toBe(0.1);
      expect(settings.llmSampleSeconds).toBe(600);

      const err = yield* Effect.flip(
        loadSettings({ ...validEnv, [`${PREFIX}_PERSON_INPUT_SIZE`]: "600" }),
      );
      expect(ConfigError.is(err) && err.keys).toEqual([`${PREFIX}_PERSON_INPUT_SIZE`]);
    }),
  );

  it.effect("reads the occupancy keys and rejects a confidence over 1", () =>
    Effect.gen(function* () {
      const settings = yield* loadSettings({
        ...validEnv,
        [`${PREFIX}_OCCUPIED_FRAMES`]: "3",
        [`${PREFIX}_EMPTY_FRAMES`]: "4",
        [`${PREFIX}_MIN_CONFIDENCE`]: "0.7",
      });
      expect(settings.occupiedFrames).toBe(3);
      expect(settings.emptyFrames).toBe(4);
      expect(settings.staffMinConfidence).toBe(0.2);
      expect(settings.minConfidence).toBe(0.7);

      const err = yield* Effect.flip(
        loadSettings({
          ...validEnv,
          [`${PREFIX}_MIN_CONFIDENCE`]: "1.5",
          [`${PREFIX}_OCCUPIED_FRAMES`]: "0",
        }),
      );
      expect(ConfigError.is(err) ? err.keys : []).toEqual([
        `${PREFIX}_MIN_CONFIDENCE`,
        `${PREFIX}_OCCUPIED_FRAMES`,
      ]);
    }),
  );

  it.effect("parses an optional staff zone polygon", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_STAFF_ZONE`]: "poly:0.05,0.15;0.35,0.15;0.35,0.45;0.05,0.45",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.staffZone?._tag).toBe("Polygon");
        }),
      ),
    ),
  );

  it.effect("reports a bad guest zone key", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_GUEST_ZONE`]: "rect:0,0,0,0.5",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_GUEST_ZONE`]);
        }),
      ),
    ),
  );

  it.effect("reads an explicit crop max side", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_CROP_MAX_SIDE`]: "256",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.cropMaxSide).toBe(256);
        }),
      ),
    ),
  );

  it.effect("reports a bad staff zone and a bad crop max side", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_STAFF_ZONE`]: "poly:0,0;1,0",
      [`${PREFIX}_CROP_MAX_SIDE`]: "0",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_CROP_MAX_SIDE`, `${PREFIX}_STAFF_ZONE`]);
        }),
      ),
    ),
  );

  it.effect("rejects a gemini URL with a user and a zero timeout", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_GEMINI_BASE_URL`]: "http://user:example-gemini-key@192.0.2.20",
      [`${PREFIX}_LLM_TIMEOUT_SECONDS`]: "0",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_GEMINI_BASE_URL`, `${PREFIX}_LLM_TIMEOUT_SECONDS`]);
          expectNoSecret(err.message);
          expectNoSecret(JSON.stringify(err));
        }),
      ),
    ),
  );

  it.effect("reads a pinned Gemini model and a thinking level", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_GEMINI_MODEL`]: "gemini-example-model",
      [`${PREFIX}_GEMINI_THINKING_LEVEL`]: "LOW",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.geminiModel).toBe("gemini-example-model");
          expect(settings.geminiThinkingLevel).toBe("LOW");
        }),
      ),
    ),
  );

  it.effect("rejects an unknown Gemini thinking level", () =>
    loadSettings({ ...validEnv, [`${PREFIX}_GEMINI_THINKING_LEVEL`]: "minimal" }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect(err.keys).toEqual([`${PREFIX}_GEMINI_THINKING_LEVEL`]);
        }),
      ),
    ),
  );

  it.effect("reads the cost guard keys", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_MOTION_THRESHOLD`]: "0",
      [`${PREFIX}_MAX_LABEL_AGE_SECONDS`]: "30",
      [`${PREFIX}_LLM_MAX_CALLS_PER_MINUTE`]: "4",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.motionThreshold).toBe(0);
          expect(settings.maxLabelAgeSeconds).toBe(30);
          expect(settings.llmMaxCallsPerMinute).toBe(4);
        }),
      ),
    ),
  );

  it.effect("rejects cost guard keys out of range", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_MOTION_THRESHOLD`]: "256",
      [`${PREFIX}_MAX_LABEL_AGE_SECONDS`]: "0",
      [`${PREFIX}_LLM_MAX_CALLS_PER_MINUTE`]: "-1",
    }).pipe(
      Effect.flip,
      Effect.tap((err) =>
        Effect.sync(() => {
          expect(ConfigError.is(err)).toBe(true);
          if (!ConfigError.is(err)) {
            return;
          }
          expect([...err.keys].sort()).toEqual([
            `${PREFIX}_LLM_MAX_CALLS_PER_MINUTE`,
            `${PREFIX}_MAX_LABEL_AGE_SECONDS`,
            `${PREFIX}_MOTION_THRESHOLD`,
          ]);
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
      [`${PREFIX}_DAHUA_CHANNEL`]: "0",
      [`${PREFIX}_FRAME_SECONDS`]: "0",
      [`${PREFIX}_SNAPSHOT_TIMEOUT_SECONDS`]: "-1",
      [`${PREFIX}_WAIT_SECONDS`]: "0x10",
      [`${PREFIX}_VISIT_GONE_SECONDS`]: "1e2",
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
            `${PREFIX}_DAHUA_PASSWORD`,
            `${PREFIX}_DAHUA_URL`,
            `${PREFIX}_DAHUA_USER`,
            `${PREFIX}_FRAME_SECONDS`,
            `${PREFIX}_HTTP_PORT`,
            `${PREFIX}_LOG_LEVEL`,
            `${PREFIX}_MAX_REMINDERS`,
            `${PREFIX}_REMINDER_SECONDS`,
            `${PREFIX}_SNAPSHOT_TIMEOUT_SECONDS`,
            `${PREFIX}_TELEGRAM_BOT_TOKEN`,
            `${PREFIX}_TELEGRAM_CHAT_ID`,
            `${PREFIX}_VISIT_GONE_SECONDS`,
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
          expect(Redacted.isRedacted(settings.geminiApiKey)).toBe(true);
          expect(Redacted.value(settings.dahuaPassword)).toBe(secretPassword);
          expect(Redacted.value(settings.telegramBotToken)).toBe(secretToken);
          expect(Redacted.value(settings.geminiApiKey)).toBe(secretGeminiKey);
          expect(String(settings.dahuaPassword)).not.toContain(secretPassword);
          expect(String(settings.telegramBotToken)).not.toContain(secretToken);
          expectNoSecret(String(settings));
          expectNoSecret(JSON.stringify(settings));
        }),
      ),
    ),
  );

  it.effect("accepts LOCAL_MODE off, shadow, and on", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_LOCAL_MODE`]: "shadow",
      [`${PREFIX}_LOCAL_MODEL_DIR`]: "/opt/models/zone",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.localMode).toBe("shadow");
          expect(settings.localModelDir).toBe("/opt/models/zone");
        }),
      ),
    ),
  );

  it.effect("accepts LOCAL_MODE on", () =>
    loadSettings({
      ...validEnv,
      [`${PREFIX}_LOCAL_MODE`]: "on",
    }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.localMode).toBe("on");
        }),
      ),
    ),
  );

  it.effect("defaults LOCAL_MODE to off when the key is missing", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.localMode).toBe("off");
        }),
      ),
    ),
  );

  it.effect("defaults LOCAL_MIN_CONFIDENCE to 0.8", () =>
    loadSettings({ ...validEnv }).pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          expect(settings.localMinConfidence).toBe(0.8);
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
