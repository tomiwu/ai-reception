import { assert, describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Layer, Logger, Redacted, References } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LiveOperatorSettingsTest } from "../../src/config/LiveOperatorSettings.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import {
  GEMINI_INSTRUCTION,
  GEMINI_PROMPT_VERSION_ID,
  makeGeminiLabeler,
} from "../../src/label/gemini/GeminiLabeler.ts";
import { Labeler, LabelerRateLimited } from "../../src/label/Labeler.ts";
import { LlmUsageLive } from "../../src/label/LlmUsage.ts";
import { LabelerTest, LabelerTestRecorder } from "../../src/label/LabelerTest.ts";
import { type FakeGeminiServer, startFakeGeminiServer } from "./fakeGeminiServer.ts";

const secretKey = "example-gemini-key";
const model = "gemini-3.5-flash-lite";
const thinkingLevel = "MINIMAL";
const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const baseSettings = (geminiBaseUrl: string, overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  frameSeconds: 2,
  snapshotTimeoutSeconds: 5,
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
  geminiApiKey: Redacted.make(secretKey),
  geminiModel: model,
  geminiThinkingLevel: thinkingLevel,
  geminiBaseUrl: new URL(geminiBaseUrl),
  llmTimeoutSeconds: 5,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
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
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SettingsConfig, baseSettings(baseUrl, overrides)),
          LlmUsageLive,
          LiveOperatorSettingsTest,
        ),
      ),
    ),
  );

const withFetch = (fetchImpl: Parameters<typeof makeGeminiLabeler>[0]) =>
  Effect.provide(
    makeGeminiLabeler(fetchImpl).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SettingsConfig, baseSettings("http://192.0.2.30/")),
          LlmUsageLive,
          LiveOperatorSettingsTest,
        ),
      ),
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
    return message.map((item) => textOf(item)).join(" ");
  }
  return JSON.stringify(message);
};

const expectNoSecrets = (text: string, jpeg: Uint8Array): void => {
  expect(text).not.toContain(secretKey);
  expect(text).not.toContain(Buffer.from(jpeg).toString("base64"));
};

const liveUntil = (ready: () => boolean, label: string) =>
  TestClock.withLive(
    Effect.gen(function* () {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        if (ready()) {
          return;
        }
        yield* Effect.sleep("2 millis");
      }
      return yield* Effect.fail(new Error(label));
    }),
  );

const waitForRequests = (fake: FakeGeminiServer, count: number) =>
  liveUntil(
    () => fake.requests.length >= count,
    `Expected ${String(count)} requests, saw ${String(fake.requests.length)}`,
  );

const sleepDelays = (clock: { currentTimeMillisUnsafe(): number }): ReadonlyArray<number> => {
  const now = clock.currentTimeMillisUnsafe();
  const value: unknown = Reflect.get(clock, "sleeps");
  if (!Array.isArray(value)) {
    return [];
  }
  const delays: Array<number> = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const timestamp: unknown = Reflect.get(entry, "timestamp");
    if (typeof timestamp === "number") {
      delays.push(timestamp - now);
    }
  }
  return delays;
};

const waitForDelay = (delayMs: number) =>
  TestClock.testClockWith((clock) =>
    liveUntil(() => sleepDelays(clock).includes(delayMs), `No sleep of ${String(delayMs)} ms`),
  );

const labelCrops = (crops: ReadonlyArray<ZoneCrop>, baseUrl: string) =>
  Labeler.pipe(
    Effect.flatMap((labeler) => labeler.label(crops)),
    withLabeler(baseUrl),
  );

describe("GeminiLabeler", () => {
  it.effect("sends the model in the path, the key in the header and one image per crop", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const base = new URL(fake.baseUrl);
        base.searchParams.set("key", secretKey);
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
          withLabeler(fake.baseUrl, { geminiBaseUrl: base }),
        );
        const request = fake.requests[0];
        assert(request !== undefined);
        assert.strictEqual(request.method, "POST");
        expect(request.url).toContain(`/v1beta/models/${model}:generateContent`);
        expect(request.url).not.toContain(secretKey);
        expect(request.body).not.toContain(secretKey);
        expect(request.headers["x-goog-api-key"]).toBe(secretKey);
        const body = JSON.parse(request.body) as {
          contents: Array<{ parts: Array<Record<string, unknown>> }>;
          generationConfig: {
            temperature: number;
            responseMimeType: string;
            responseSchema: { required?: ReadonlyArray<string> };
            thinkingConfig: { thinkingLevel: string };
          };
        };
        const parts = body.contents[0]?.parts ?? [];
        const texts = parts.flatMap((part) => (typeof part.text === "string" ? [part.text] : []));
        expect(texts).toEqual([GEMINI_INSTRUCTION, "zone: guest", "zone: staff"]);
        const imageParts = parts.filter((part) => "inline_data" in part);
        assert.strictEqual(imageParts.length, 2);
        const image = imageParts[0]?.inline_data as { mime_type: string; data: string };
        expect(image.mime_type).toBe("image/jpeg");
        expect(image.data).toBe(Buffer.from(tinyJpeg).toString("base64"));
        expect(body.generationConfig.temperature).toBe(0);
        expect(body.generationConfig.responseMimeType).toBe("application/json");
        expect(body.generationConfig.responseSchema.required).toEqual(["zones"]);
        expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel });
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
              { zone: "staff", persons: 0, confidence: 0 },
              { zone: "guest", persons: 2, confidence: 1 },
            ]),
          },
        ]);
        const at = yield* Clock.currentTimeMillis;
        const labels = yield* labelCrops([crop("guest"), crop("staff")], fake.baseUrl);
        assert.strictEqual(labels.length, 2);
        assert.strictEqual(labels[0]?.zone, "guest");
        assert.strictEqual(labels[0]?.persons, 2);
        assert.strictEqual(labels[0]?.confidence, 1);
        assert.strictEqual(labels[0]?.at, at);
        assert.strictEqual(labels[1]?.zone, "staff");
        assert.strictEqual(labels[1]?.persons, 0);
        assert.strictEqual(labels[1]?.confidence, 0);
        assert.strictEqual(labels[1]?.model, model);
        assert.strictEqual(labels[1]?.at, at);
        assert.strictEqual(labels[0]?.promptVersion, GEMINI_PROMPT_VERSION_ID);
      }),
    ),
  );

  it.effect("fails with LabelerBadResponse for bad JSON and does not retry", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: {
              candidates: [{ content: { parts: [{ text: secretKey }] } }],
            },
          },
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([{ zone: "guest", persons: 0, confidence: 0.5 }]),
          },
        ]);
        const error = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(Effect.flip);
        assert.strictEqual(error._tag, "LabelerBadResponse");
        expectNoSecrets(JSON.stringify(error), tinyJpeg);
        assert.strictEqual(fake.requests.length, 1);
      }),
    ),
  );

  it.effect("fails with LabelerBadResponse for a bad envelope", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const bodies = [
          "not-json",
          { candidates: [] },
          { candidates: [{ content: { parts: [{}] } }] },
        ];
        for (const body of bodies) {
          fake.setScripts([{ kind: "json", status: 200, body }]);
          const error = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(Effect.flip);
          assert.strictEqual(error._tag, "LabelerBadResponse");
          expectNoSecrets(JSON.stringify(error), tinyJpeg);
        }
      }),
    ),
  );

  it.effect("fails with LabelerBadResponse when the HTTP body is not JSON", () =>
    Effect.gen(function* () {
      const fetchImpl = () =>
        Promise.resolve({
          status: 200,
          headers: { get: () => null },
          text: () => Promise.resolve(secretKey),
        });
      const error = yield* Labeler.pipe(
        Effect.flatMap((labeler) => labeler.label([crop("guest")])),
        withFetch(fetchImpl),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "LabelerBadResponse");
      expectNoSecrets(JSON.stringify(error), tinyJpeg);
    }),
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
        const error = yield* labelCrops([crop("guest"), crop("staff")], fake.baseUrl).pipe(
          Effect.flip,
        );
        assert.strictEqual(error._tag, "LabelerBadResponse");
      }),
    ),
  );

  it.effect("fails with LabelerBadResponse for an extra zone or a bad value", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const bodies = [
          goodGeminiBody([
            { zone: "guest", persons: 1, confidence: 0.4 },
            { zone: "staff", persons: 0, confidence: 0.4 },
          ]),
          goodGeminiBody([
            { zone: "guest", persons: 1, confidence: 0.4 },
            { zone: "guest", persons: 2, confidence: 0.4 },
          ]),
          goodGeminiBody([{ zone: "guest", persons: -1, confidence: 0.4 }]),
          goodGeminiBody([{ zone: "guest", persons: 1.5, confidence: 0.4 }]),
          goodGeminiBody([{ zone: "guest", persons: 1, confidence: 1.1 }]),
        ];
        for (const body of bodies) {
          const before = fake.requests.length;
          fake.setScripts([{ kind: "json", status: 200, body }]);
          const error = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(Effect.flip);
          assert.strictEqual(error._tag, "LabelerBadResponse");
          expectNoSecrets(JSON.stringify(error), tinyJpeg);
          assert.strictEqual(fake.requests.length, before + 1);
        }
      }),
    ),
  );

  it.effect("fails with LabelerRateLimited on HTTP 429 without retry", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          { kind: "json", status: 429, body: { error: secretKey } },
          {
            kind: "json",
            status: 200,
            body: goodGeminiBody([{ zone: "guest", persons: 0, confidence: 0.5 }]),
          },
        ]);
        const error = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(Effect.flip);
        assert.strictEqual(error._tag, "LabelerRateLimited");
        if (error._tag === "LabelerRateLimited") {
          assert.strictEqual(error.retryAfterSeconds, 2);
        }
        expectNoSecrets(JSON.stringify(error), tinyJpeg);
        assert.strictEqual(fake.requests.length, 1);
      }),
    ),
  );

  it.effect("omits retryAfterSeconds when HTTP 429 has no Retry-After header", () =>
    Effect.gen(function* () {
      let calls = 0;
      const error = yield* Labeler.pipe(
        Effect.flatMap((labeler) => labeler.label([crop("guest")])),
        withFetch(() => {
          calls += 1;
          return Promise.resolve({
            status: 429,
            headers: { get: () => null },
            text: () => Promise.resolve(secretKey),
          });
        }),
        Effect.flip,
      );
      assert.strictEqual(calls, 1);
      assert.strictEqual(error._tag, "LabelerRateLimited");
      if (error._tag === "LabelerRateLimited") {
        assert.strictEqual(error.retryAfterSeconds, undefined);
      }
      expectNoSecrets(JSON.stringify(error), tinyJpeg);
    }),
  );

  it.effect("reports a network error as HTTP status 0 and does not retry", () =>
    Effect.gen(function* () {
      let calls = 0;
      const error = yield* Labeler.pipe(
        Effect.flatMap((labeler) => labeler.label([crop("guest")])),
        withFetch(() => {
          calls += 1;
          return Promise.reject(new Error(`connect ${secretKey}`));
        }),
        Effect.flip,
      );
      assert.strictEqual(calls, 1);
      assert.strictEqual(error._tag, "LabelerHttpError");
      if (error._tag === "LabelerHttpError") {
        assert.strictEqual(error.status, 0);
      }
      expectNoSecrets(JSON.stringify(error), tinyJpeg);
    }),
  );

  it.effect(
    "retries on HTTP 500 and then succeeds",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([
            { kind: "json", status: 500, body: { error: secretKey } },
            {
              kind: "json",
              status: 200,
              body: goodGeminiBody([{ zone: "guest", persons: 1, confidence: 0.6 }]),
            },
          ]);
          const fiber = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(Effect.forkChild);
          yield* waitForRequests(fake, 1);
          yield* waitForDelay(1_000);
          yield* TestClock.adjust("1 second");
          const labels = yield* Fiber.join(fiber);
          assert.strictEqual(labels[0]?.persons, 1);
          assert.strictEqual(fake.requests.length, 2);
          expectNoSecrets(JSON.stringify(labels), tinyJpeg);
        }),
      ),
    { timeout: 15_000 },
  );

  it.effect(
    "stops after two retries when HTTP 500 continues",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([
            { kind: "json", status: 500, body: { error: "1" } },
            { kind: "json", status: 502, body: { error: "2" } },
            { kind: "json", status: 503, body: { error: "3" } },
            {
              kind: "json",
              status: 200,
              body: goodGeminiBody([{ zone: "guest", persons: 1, confidence: 0.6 }]),
            },
          ]);
          const fiber = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(
            Effect.flip,
            Effect.forkChild,
          );
          yield* waitForRequests(fake, 1);
          yield* waitForDelay(1_000);
          yield* TestClock.adjust("1 second");
          yield* waitForRequests(fake, 2);
          yield* waitForDelay(2_000);
          yield* TestClock.adjust("2 seconds");
          const error = yield* Fiber.join(fiber);
          assert.strictEqual(error._tag, "LabelerHttpError");
          if (error._tag === "LabelerHttpError") {
            assert.strictEqual(error.status, 503);
          }
          assert.strictEqual(fake.requests.length, 3);
        }),
      ),
    { timeout: 15_000 },
  );

  it.effect(
    "keeps an HTTP 500 when the error body cannot be read",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const fetchImpl = () => {
          calls += 1;
          if (calls < 3) {
            return Promise.resolve({
              status: 500,
              headers: { get: () => null },
              text: () => Promise.reject(new Error(secretKey)),
            });
          }
          return Promise.resolve({
            status: 200,
            headers: { get: () => null },
            text: () =>
              Promise.resolve(
                JSON.stringify(goodGeminiBody([{ zone: "guest", persons: 1, confidence: 0.5 }])),
              ),
          });
        };
        const fiber = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest")])),
          withFetch(fetchImpl),
          Effect.forkChild,
        );
        yield* waitForDelay(1_000);
        assert.strictEqual(calls, 1);
        yield* TestClock.adjust("1 second");
        yield* waitForDelay(2_000);
        assert.strictEqual(calls, 2);
        yield* TestClock.adjust("2 seconds");
        const labels = yield* Fiber.join(fiber);
        assert.strictEqual(calls, 3);
        assert.strictEqual(labels[0]?.persons, 1);
        expectNoSecrets(JSON.stringify(labels), tinyJpeg);
      }),
    { timeout: 15_000 },
  );

  it.effect(
    "retries a fetch timeout and does not report HTTP status 0",
    () =>
      Effect.gen(function* () {
        for (const name of ["TimeoutError", "AbortError"]) {
          let calls = 0;
          const fetchImpl = () => {
            calls += 1;
            const error = new Error("The operation was aborted due to timeout");
            error.name = name;
            return Promise.reject(error);
          };
          const fiber = yield* Labeler.pipe(
            Effect.flatMap((labeler) => labeler.label([crop("guest")])),
            withFetch(fetchImpl),
            Effect.flip,
            Effect.forkChild,
          );
          yield* waitForDelay(1_000);
          assert.strictEqual(calls, 1);
          yield* TestClock.adjust("1 second");
          yield* waitForDelay(2_000);
          assert.strictEqual(calls, 2);
          yield* TestClock.adjust("2 seconds");
          const error = yield* Fiber.join(fiber);
          assert.strictEqual(calls, 3);
          assert.strictEqual(error._tag, "LabelerTimeout");
          expectNoSecrets(JSON.stringify(error), tinyJpeg);
        }
      }),
    { timeout: 15_000 },
  );

  it.effect(
    "retries a timeout twice with the test clock and then fails",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([{ kind: "hang" }, { kind: "hang" }, { kind: "hang" }, { kind: "hang" }]);
          const fiber = yield* labelCrops([crop("guest")], fake.baseUrl).pipe(
            Effect.flip,
            Effect.forkChild,
          );
          const backoffMs = [1_000, 2_000];
          for (let attempt = 0; attempt < 3; attempt++) {
            yield* waitForRequests(fake, attempt + 1);
            yield* waitForDelay(5_000);
            yield* TestClock.adjust(4_999);
            assert.strictEqual(fake.requests.length, attempt + 1);
            yield* TestClock.adjust(1);
            const delay = backoffMs[attempt];
            if (delay !== undefined) {
              yield* waitForDelay(delay);
              yield* TestClock.adjust(delay - 1);
              assert.strictEqual(fake.requests.length, attempt + 1);
              yield* TestClock.adjust(1);
            }
          }
          const error = yield* Fiber.join(fiber);
          assert.strictEqual(error._tag, "LabelerTimeout");
          assert.strictEqual(fake.requests.length, 3);
        }),
      ),
    { timeout: 15_000 },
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
        yield* labelCrops([crop("guest", jpeg)], fake.baseUrl).pipe(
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
        expect(logs.length).toBeGreaterThan(0);
        expect(text).toContain(`"model":"${model}"`);
        expect(text).toContain('"zones":["guest"]');
        expect(text).toContain('"promptTokenCount":100');
        expect(text).toContain('"candidatesTokenCount":20');
        expect(text).toContain('"durationMs":');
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

  it.effect("returns a scripted error and counts the call", () =>
    Effect.gen(function* () {
      const layers = LabelerTest([new LabelerRateLimited({ retryAfterSeconds: 3 })]);
      yield* Effect.gen(function* () {
        const error = yield* Labeler.pipe(
          Effect.flatMap((labeler) => labeler.label([crop("guest")])),
          Effect.flip,
        );
        const recorder = yield* LabelerTestRecorder;
        assert.strictEqual(error._tag, "LabelerRateLimited");
        if (error._tag === "LabelerRateLimited") {
          assert.strictEqual(error.retryAfterSeconds, 3);
        }
        assert.strictEqual(yield* recorder.callCount, 1);
        assert.strictEqual((yield* recorder.crops).length, 1);
      }).pipe(Effect.provide(layers));
    }),
  );
});
