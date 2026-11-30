import { assert, describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Logger, Redacted, References } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.js";
import type { ZoneCrop } from "../../src/frames/ImageOps.js";
import { Labeler } from "../../src/label/Labeler.js";
import { makeGeminiLabeler } from "../../src/label/gemini/GeminiLabeler.js";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.js";
import { type FakeGeminiServer, startFakeGeminiServer } from "./fakeGeminiServer.js";

const secretKey = "example-gemini-key";
const model = "gemini-flash-lite-latest";
const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const baseSettings = (geminiBaseUrl: string, overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  frameSeconds: 2,
  snapshotTimeoutSeconds: 5,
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
  geminiApiKey: Redacted.make(secretKey),
  geminiModel: model,
  geminiBaseUrl: new URL(geminiBaseUrl),
  llmTimeoutSeconds: 5,
  ...overrides,
});

const crop = (zone: "guest" | "staff", jpeg = tinyJpeg): ZoneCrop => ({
  zone,
  jpeg,
  thumbnail: new Uint8Array(32 * 32),
  width: 10,
  height: 10,
  at: 1_000,
});

const goodGeminiBody = (
  zones: ReadonlyArray<{ zone: "guest" | "staff"; persons: number; confidence: number }>,
) =>
  ({
    candidates: [
      {
        content: {
          parts: [{ text: JSON.stringify({ zones }) }],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
    },
  }) as const;

const withLabeler = (baseUrl: string, overrides: Partial<Settings> = {}) =>
  Effect.provide(
    makeGeminiLabeler().pipe(
      Layer.provide(Layer.succeed(SettingsConfig, baseSettings(baseUrl, overrides))),
    ),
  );

const withFake = <A, E, R>(use: (fake: FakeGeminiServer) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => startFakeGeminiServer()),
    use,
    (fake) => Effect.promise(() => fake.close()),
  );

const textOf = (message: unknown): string => {
  if (typeof message === "string") {
    return message;
  }
  if (Array.isArray(message)) {
    return message.map(String).join(" ");
  }
  return JSON.stringify(message);
};

const expectNoSecrets = (text: string, jpeg: Uint8Array): void => {
  expect(text).not.toContain(secretKey);
  expect(text).not.toContain(Buffer.from(jpeg).toString("base64"));
};

const sleepCount = (clock: object): number => {
  const value: unknown = Reflect.get(clock, "sleeps");
  return Array.isArray(value) ? value.length : 0;
};

const waitForRetrySleep = (fake: FakeGeminiServer, requestCount: number) =>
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

describe("GeminiLabeler", () => {
  it.effect("sends the model in the path, the key in the header and one image per crop", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([
              { zone: "guest", persons: 1, confidence: 0.9 },
              { zone: "staff", persons: 0, confidence: 0.8 },
            ]),
          },
        ]);
        yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest"), crop("staff")])),
          withLabeler(fake.baseUrl),
        );
        const request = fake.requests[0];
        assert(request !== undefined);
        assert.strictEqual(request.method, "POST");
        expect(request.url).toContain(`/v1beta/models/${model}:generateContent`);
        expect(request.url).not.toContain(secretKey);
        expect(request.headers["x-goog-api-key"]).toBe(secretKey);
        const body = JSON.parse(request.body) as Record<string, unknown>;
        const contents = body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
        const parts = contents[0]?.parts ?? [];
        const imageParts = parts.filter((part) => "inline_data" in part);
        assert.strictEqual(imageParts.length, 2);
        const generationConfig = body.generationConfig as Record<string, unknown>;
        expect(generationConfig.responseMimeType).toBe("application/json");
        expect(generationConfig.responseSchema).toBeDefined();
      }),
    ),
  );

  it.effect("returns labels for a good response", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([
              { zone: "guest", persons: 2, confidence: 0.75 },
              { zone: "staff", persons: 1, confidence: 0.95 },
            ]),
          },
        ]);
        const labels = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest"), crop("staff")])),
          withLabeler(fake.baseUrl),
        );
        assert.strictEqual(labels.length, 2);
        assert.strictEqual(labels[0]?.zone, "guest");
        assert.strictEqual(labels[0]?.persons, 2);
        assert.strictEqual(labels[1]?.zone, "staff");
        assert.strictEqual(labels[1]?.model, model);
      }),
    ),
  );

  it.effect("fails with LabelerBadResponse for bad JSON", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: {
              candidates: [{ content: { parts: [{ text: "not-json" }] } }],
            },
          },
        ]);
        const error = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest")])),
          withLabeler(fake.baseUrl),
          Effect.flip,
        );
        assert.strictEqual(error._tag, "LabelerBadResponse");
      }),
    ),
  );

  it.effect("fails with LabelerBadResponse when a zone is missing", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([{ zone: "guest", persons: 0, confidence: 0.5 }]),
          },
        ]);
        const error = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest"), crop("staff")])),
          withLabeler(fake.baseUrl),
          Effect.flip,
        );
        assert.strictEqual(error._tag, "LabelerBadResponse");
      }),
    ),
  );

  it.effect("fails with LabelerRateLimited on HTTP 429 without retry", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          { kind: "json", status: 429, body: { error: "rate limit" } },
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([{ zone: "guest", persons: 0, confidence: 0.5 }]),
          },
        ]);
        const error = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest")])),
          withLabeler(fake.baseUrl),
          Effect.flip,
        );
        assert.strictEqual(error._tag, "LabelerRateLimited");
        if (error._tag === "LabelerRateLimited") {
          assert.strictEqual(error.retryAfterSeconds, 2);
        }
        assert.strictEqual(fake.requests.length, 1);
      }),
    ),
  );

  it.effect(
    "retries on HTTP 500 and then succeeds",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([
            { kind: "json", status: 500, body: { error: "server" } },
            {
              kind: "json",
              status: 200,
              body: goodGeminiBody([{ zone: "guest", persons: 1, confidence: 0.6 }]),
            },
          ]);
          const fiber = yield* Labeler.pipe(
            Effect.flatMap((labeler) => labeler.label([crop("guest")])),
            withLabeler(fake.baseUrl),
            Effect.forkChild,
          );
          yield* waitForRetrySleep(fake, 1);
          yield* TestClock.adjust("1 second");
          const labels = yield* Fiber.join(fiber);
          assert.strictEqual(labels[0]?.persons, 1);
          assert.strictEqual(fake.requests.length, 2);
        }),
      ),
    { timeout: 15_000 },
  );

  it.effect(
    "fails with LabelerTimeout when the server does not answer",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([{ kind: "hang" }, { kind: "hang" }, { kind: "hang" }]);
          const done = yield* Deferred.make<string>();
          yield* Labeler.pipe(
            Effect.flatMap((labeler) => labeler.label([crop("guest")])),
            withLabeler(fake.baseUrl),
            Effect.flip,
            Effect.flatMap((error) => Deferred.succeed(done, error._tag)),
            Effect.forkDetach({ startImmediately: true }),
          );
          yield* Effect.yieldNow;
          for (let attempt = 0; attempt < 3; attempt++) {
            yield* TestClock.adjust(5_000);
            if (attempt < 2) {
              yield* TestClock.adjust(1000 * 2 ** attempt);
            }
          }
          assert.strictEqual(yield* Deferred.await(done), "LabelerTimeout");
        }),
      ),
    { timeout: 30_000 },
  );

  it.effect("never logs the api key or base64 image data", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const jpeg = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([{ zone: "guest", persons: 0, confidence: 0.4 }]),
          },
        ]);
        const logs: Array<string> = [];
        yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest", jpeg)])),
          withLabeler(fake.baseUrl),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>((options) => {
                logs.push(textOf(options.message));
              }),
            ]),
          ),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
        );
        const text = logs.join("\n");
        expectNoSecrets(text, jpeg);
      }),
    ),
  );
});

describe("LabelerTest", () => {
  it.effect("records crops and returns scripted labels", () =>
    Effect.gen(function* () {
      const script = [
        [
          { zone: "guest" as const, persons: 1, confidence: 0.9, model: "test", at: 1 },
          { zone: "staff" as const, persons: 0, confidence: 0.5, model: "test", at: 1 },
        ],
      ];
      const layers = LabelerTest(script);
      yield* Effect.gen(function* () {
        const labels = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest"), crop("staff")])),
        );
        const recorder = yield* LabelerTestRecorder;
        const count = yield* recorder.callCount;
        const recorded = yield* recorder.crops;
        assert.strictEqual(count, 1);
        assert.strictEqual(recorded.length, 1);
        assert.strictEqual(labels[0]?.persons, 1);
      }).pipe(Effect.provide(layers));
    }),
  );
});
