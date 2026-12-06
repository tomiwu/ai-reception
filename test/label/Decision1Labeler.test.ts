import { Buffer } from "node:buffer";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LiveOperatorSettingsFromConfig } from "../../src/config/LiveOperatorSettings.ts";
import { decision1CostUsd } from "../../src/core/decision1Cost.ts";
import {
  DEFAULT_DECISION1_QUESTIONS,
  type DecisionQuestion,
} from "../../src/core/decision1Questions.ts";
import { FaceBlur, FaceBlurError, FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import {
  buildDecision1RequestBody,
  Decision1Labeler,
  makeDecision1Labeler,
} from "../../src/label/gemini/Decision1Labeler.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import { type FakeDecision1Server, startFakeDecision1Server } from "./fakeDecision1Server.ts";

const secretKey = "example-gemini-key";
const model = "gemini-decision-1";
const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const blurredJpeg = new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]);

const baseSettings = (geminiBaseUrl: string, overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
  geminiApiKey: Redacted.make(secretKey),
  geminiBaseUrl: new URL(geminiBaseUrl),
  llmTimeoutSeconds: 5,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  decision1MaxCallsPerMinute: 5,
  decision1MaxCallsPerDay: 100,
  ...overrides,
});

const evaluateSettings = (overrides: Partial<Settings> = {}): Settings =>
  baseSettings("https://generativelanguage.googleapis.com/", {
    decision1MaxCallsPerMinute: 1,
    decision1MaxCallsPerDay: 2,
    guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
    ...overrides,
  });

type Options = {
  readonly settings?: Partial<Settings>;
  readonly faceBlur?: Layer.Layer<FaceBlur>;
  readonly fetchImpl?: Parameters<typeof makeDecision1Labeler>[0];
};

const withDecision1 = (baseUrl: string, options: Options = {}) => {
  const config = Layer.succeed(SettingsConfig, baseSettings(baseUrl, options.settings));
  return Effect.provide(
    makeDecision1Labeler(options.fetchImpl).pipe(
      Layer.provide(
        Layer.mergeAll(
          config,
          LlmReplayBudgetLive.pipe(Layer.provide(config)),
          options.faceBlur ?? FaceBlurNoop,
          LiveOperatorSettingsFromConfig.pipe(Layer.provide(config)),
        ),
      ),
    ),
  );
};

const withEvaluateDecision1 = (options: Options = {}) => {
  const config = Layer.succeed(SettingsConfig, evaluateSettings(options.settings));
  return Effect.provide(
    makeDecision1Labeler(options.fetchImpl).pipe(
      Layer.provide(
        Layer.mergeAll(
          config,
          LlmReplayBudgetLive.pipe(Layer.provide(config)),
          options.faceBlur ?? FaceBlurNoop,
          LiveOperatorSettingsFromConfig.pipe(Layer.provide(config)),
        ),
      ),
    ),
  );
};

const withFake = <A, E, R>(use: (fake: FakeDecision1Server) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => startFakeDecision1Server()),
    use,
    (fake) => Effect.promise(() => fake.close()),
  );

const goodAnswers = {
  waiting_guest: { noul: 0.82, confidence: 0.9 },
  staff_present: { noul: 0.1, confidence: 0.88 },
  passing_by: { noul: 0.2, confidence: 0.7 },
  staff_on_phone: { noul: 0.05, confidence: 0.75 },
} as const;

const evaluateGoodBody = {
  answers: {
    waiting_guest: { noul: 0.8, confidence: 0.9 },
    staff_present: { noul: 0.1, confidence: 0.85 },
    passing_by: { noul: 0.2, confidence: 0.7 },
    staff_on_phone: { noul: 0.05, confidence: 0.6 },
  },
  usage: { total_input_tokens: 120 },
};

const okScript = (inputTokens = 10) => ({
  status: 200,
  body: { answers: goodAnswers, usage: { total_input_tokens: inputTokens } },
});

const question = (id: string, enabled = true): DecisionQuestion => ({
  id,
  text: `Question ${id}?`,
  enabled,
  role: "info",
});

const labelTiny = Effect.flatMap(Decision1Labeler, (decision1) =>
  decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true }),
);

type SentBody = {
  readonly model: string;
  readonly input: ReadonlyArray<Record<string, unknown>>;
  readonly questions: Record<string, { readonly type: string; readonly instructions: string }>;
};

describe("Decision1Labeler", () => {
  it("builds a v1beta decisions body with enabled noul questions only", () => {
    const enabled = DEFAULT_DECISION1_QUESTIONS.filter((item) => item.enabled);
    const body = buildDecision1RequestBody("gemini-decision-1", tinyJpeg, enabled) as {
      model: string;
      input: ReadonlyArray<{ type: string }>;
      questions: Record<string, { type: string }>;
    };
    expect(body.model).toBe("gemini-decision-1");
    expect(body.input[0]?.type).toBe("image");
    expect(body.questions.waiting_guest?.type).toBe("noul");
    expect(Object.keys(body.questions).sort()).toEqual(
      ["passing_by", "staff_on_phone", "staff_present", "waiting_guest"].sort(),
    );
  });

  it.effect(
    "posts model, one image block and all default noul questions to /v1beta/decisions",
    () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([okScript()]);
          const outcome = yield* labelTiny;
          assert.isTrue(outcome.ok);
          expect(fake.requests).toHaveLength(1);
          const request = fake.requests[0];
          expect(request?.method).toBe("POST");
          expect(request?.url).toBe("/v1beta/decisions");
          expect(request?.headers["x-goog-api-key"]).toBe(secretKey);
          const sent: SentBody = JSON.parse(request?.body ?? "{}");
          expect(sent.model).toBe(model);
          expect(sent.input).toEqual([
            {
              type: "image",
              data: Buffer.from(tinyJpeg).toString("base64"),
              mime_type: "image/jpeg",
              resolution: "medium",
            },
          ]);
          expect(Object.keys(sent.questions).sort()).toEqual([
            "passing_by",
            "staff_on_phone",
            "staff_present",
            "waiting_guest",
          ]);
          for (const entry of Object.values(sent.questions)) {
            expect(entry.type).toBe("noul");
          }
          expect(sent.questions.waiting_guest?.instructions).toContain("waiting for service");
          expect(sent.questions.waiting_guest?.instructions).toContain("QR stand");
          expect(request?.body).not.toContain("generateContent");
        }).pipe(withDecision1(fake.baseUrl)),
      ),
  );

  it.effect("sends only enabled question ids in one request", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([okScript(1200)]);
        const outcome = yield* labelTiny;
        assert.isTrue(outcome.ok);
        expect(fake.requests).toHaveLength(1);
        const sent: SentBody = JSON.parse(fake.requests[0]?.body ?? "{}");
        expect(Object.keys(sent.questions).sort()).toEqual(["staff_present", "waiting_guest"]);
        expect(outcome.answers.map((answer) => answer.id)).toEqual([
          "waiting_guest",
          "staff_present",
        ]);
      }).pipe(
        withDecision1(fake.baseUrl, {
          settings: {
            decision1Questions: [
              question("waiting_guest"),
              question("staff_present"),
              question("passing_by", false),
            ],
          },
        }),
      ),
    ),
  );

  it.effect("does not call the API when no question is enabled", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        expect(yield* labelTiny).toEqual({ ok: false, reason: "no_enabled_questions" });
        expect(fake.requests).toHaveLength(0);
      }).pipe(
        withDecision1(fake.baseUrl, {
          settings: { decision1Questions: [question("waiting_guest", false)] },
        }),
      ),
    ),
  );

  it.effect("rejects unblurred images without calling the API", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelBlurredImage({
          jpeg: tinyJpeg,
          faceBlurred: false as unknown as true,
        });
        expect(outcome).toEqual({ ok: false, reason: "face_blur_required" });
        expect(fake.requests).toHaveLength(0);
      }).pipe(withDecision1(fake.baseUrl)),
    ),
  );

  it.effect("labelFromFrame sends the face-blurred frame, not the raw frame", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([okScript()]);
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelFromFrame({
          frameJpeg: tinyJpeg,
          crops: [],
          personBoxes: undefined,
        });
        assert.isTrue(outcome.ok);
        const sent: SentBody = JSON.parse(fake.requests[0]?.body ?? "{}");
        expect(sent.input[0]?.data).toBe(Buffer.from(blurredJpeg).toString("base64"));
      }).pipe(
        withDecision1(fake.baseUrl, {
          faceBlur: Layer.succeed(FaceBlur, {
            llmCrops: (input) => Effect.succeed(input.crops),
            llmFrameJpeg: () => Effect.succeed(blurredJpeg),
          }),
        }),
      ),
    ),
  );

  it.effect("labelFromFrame returns a failure and does not call the API when face blur fails", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelFromFrame({
          frameJpeg: tinyJpeg,
          crops: [],
          personBoxes: undefined,
        });
        expect(outcome).toEqual({ ok: false, reason: "face_blur_failed" });
        expect(fake.requests).toHaveLength(0);
      }).pipe(
        withDecision1(fake.baseUrl, {
          faceBlur: Layer.succeed(FaceBlur, {
            llmCrops: () => Effect.fail(new FaceBlurError({ reason: "detector_failed" })),
            llmFrameJpeg: () => Effect.fail(new FaceBlurError({ reason: "detector_failed" })),
          }),
        }),
      ),
    ),
  );

  for (const [status, reason] of [
    [429, "rate_limited_remote"],
    [400, "bad_request"],
    [503, "http_503"],
  ] as const) {
    it.effect(`returns a failure on HTTP ${String(status)} and does not throw`, () =>
      withFake((fake) =>
        Effect.gen(function* () {
          fake.setScripts([{ status, body: { error: "example" } }]);
          expect(yield* labelTiny).toEqual({ ok: false, reason });
        }).pipe(withDecision1(fake.baseUrl)),
      ),
    );
  }

  it.effect("returns a failure on a bad body or a missing answer", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          { status: 200, body: { answers: { waiting_guest: { noul: "high" } } } },
          { status: 200, body: { answers: { staff_present: { noul: 0.5, confidence: 0.5 } } } },
        ]);
        expect(yield* labelTiny).toEqual({ ok: false, reason: "bad_response" });
        expect(yield* labelTiny).toEqual({ ok: false, reason: "missing_answer" });
      }).pipe(withDecision1(fake.baseUrl)),
    ),
  );

  it.effect("returns a failure when the network fails", () =>
    labelTiny.pipe(
      Effect.tap((outcome) =>
        Effect.sync(() => expect(outcome).toEqual({ ok: false, reason: "http_error" })),
      ),
      withDecision1("http://192.0.2.1", {
        fetchImpl: () => Promise.reject(new Error("connection refused")),
      }),
    ),
  );

  it.effect("returns a timeout failure after LLM_TIMEOUT_SECONDS", () =>
    Effect.gen(function* () {
      let aborted = false;
      const fiber = yield* labelTiny.pipe(
        withDecision1("http://192.0.2.1", {
          fetchImpl: (_url, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                aborted = true;
                reject(new Error("aborted"));
              });
            }),
        }),
        Effect.forkChild,
      );
      for (let step = 0; step < 10 && fiber.pollUnsafe() === undefined; step += 1) {
        yield* TestClock.adjust("5 seconds");
      }
      expect(yield* Fiber.join(fiber)).toEqual({ ok: false, reason: "timeout" });
      expect(aborted).toBe(true);
    }),
  );

  it.effect("returns noul, confidence, latency, tokens, and cost per answer", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([okScript(2000)]);
        const outcome = yield* labelTiny;
        assert.isTrue(outcome.ok);
        expect(outcome.model).toBe(model);
        expect(outcome.answers).toEqual(
          Object.entries(goodAnswers).map(([id, answer]) => ({
            id,
            noul: answer.noul,
            confidence: answer.confidence,
            latencyMs: 0,
            inputTokens: 2000,
            costUsd: decision1CostUsd(2000),
          })),
        );
        expect(decision1CostUsd(2000)).toBeCloseTo(0.0002, 10);
      }).pipe(withDecision1(fake.baseUrl)),
    ),
  );

  it.effect("enforces the per-minute rate limit and frees calls after one minute", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts(Array.from({ length: 6 }, () => okScript()));
        for (let index = 0; index < 5; index += 1) {
          expect((yield* labelTiny).ok).toBe(true);
        }
        expect(yield* labelTiny).toEqual({ ok: false, reason: "rate_limited" });
        expect(fake.requests).toHaveLength(5);
        yield* TestClock.adjust("1 minute");
        expect((yield* labelTiny).ok).toBe(true);
        expect(fake.requests).toHaveLength(6);
      }).pipe(withDecision1(fake.baseUrl, { settings: { decision1MaxCallsPerMinute: 5 } })),
    ),
  );

  it.effect("enforces the per-day call cap separately from the Gemini budget setting", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([okScript(), okScript()]);
        expect((yield* labelTiny).ok).toBe(true);
        yield* TestClock.adjust("23 hours");
        expect(yield* labelTiny).toEqual({ ok: false, reason: "daily_quota" });
        expect(fake.requests).toHaveLength(1);
        yield* TestClock.adjust("1 hour");
        expect((yield* labelTiny).ok).toBe(true);
        expect(fake.requests).toHaveLength(2);
      }).pipe(
        withDecision1(fake.baseUrl, {
          settings: { decision1MaxCallsPerDay: 1, llmMaxCallsPerDay: 10_000 },
        }),
      ),
    ),
  );

  it.effect("evaluate returns a failed result on HTTP 429 and does not throw", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const result = yield* labeler.evaluate(tinyJpeg, []);
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "http_429");
      }
    }).pipe(
      withEvaluateDecision1({
        settings: { decision1MaxCallsPerMinute: 12 },
        fetchImpl: async () => ({
          status: 429,
          text: async () => "rate limited",
        }),
      }),
    ),
  );

  it.effect("evaluate enforces the per-day decision1 cap", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const first = yield* labeler.evaluate(tinyJpeg, []);
      const second = yield* labeler.evaluate(tinyJpeg, []);
      const third = yield* labeler.evaluate(tinyJpeg, []);
      assert.strictEqual(first.ok, true);
      assert.strictEqual(second.ok, true);
      assert.strictEqual(third.ok, false);
      if (!third.ok) {
        assert.strictEqual(third.reason, "daily_quota");
      }
    }).pipe(
      withEvaluateDecision1({
        settings: { decision1MaxCallsPerMinute: 12 },
        fetchImpl: async () => ({
          status: 200,
          text: async () => JSON.stringify(evaluateGoodBody),
        }),
      }),
    ),
  );

  it.effect("evaluate parses noul answers and never puts the api key in the request url", () => {
    const capture = { requestUrl: "" };
    return Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const result = yield* labeler.evaluate(tinyJpeg, []);
      assert.strictEqual(result.ok, true);
      if (result.ok) {
        assert.strictEqual(result.answers.length, 4);
      }
      expect(capture.requestUrl).not.toContain(secretKey);
    }).pipe(
      withEvaluateDecision1({
        settings: { decision1MaxCallsPerMinute: 12 },
        fetchImpl: async (url, init) => {
          capture.requestUrl = url;
          expect(init?.body ?? "").not.toContain(secretKey);
          return {
            status: 200,
            text: async () => JSON.stringify(evaluateGoodBody),
          };
        },
      }),
    );
  });

  it.effect("evaluate gives the timeout reason when the call takes too long", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const fiber = yield* labeler.evaluate(tinyJpeg, []).pipe(Effect.forkChild);
      yield* TestClock.adjust("16 seconds");
      const result = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result, { ok: false, reason: "timeout", latencyMs: 15_000 });
    }).pipe(
      withEvaluateDecision1({
        settings: { llmTimeoutSeconds: 15 },
        fetchImpl: () => new Promise(() => {}),
      }),
    ),
  );

  it.effect("evaluate gives bad_response for a body that is not JSON", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const result = yield* labeler.evaluate(tinyJpeg, []);
      assert.deepStrictEqual(result, { ok: false, reason: "bad_response", latencyMs: 0 });
    }).pipe(
      withEvaluateDecision1({
        fetchImpl: async () => ({
          status: 200,
          text: async () => "not json",
        }),
      }),
    ),
  );
});
