import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { DEFAULT_DECISION1_QUESTIONS } from "../../src/core/decision1Questions.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import {
  buildDecision1RequestBody,
  Decision1Labeler,
  makeDecision1Labeler,
} from "../../src/label/gemini/Decision1Labeler.ts";

const secretKey = "example-gemini-key";
const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const baseSettings = (overrides: Partial<Settings> = {}): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make(secretKey),
  geminiBaseUrl: new URL("https://generativelanguage.googleapis.com/"),
  decision1MaxCallsPerMinute: 1,
  decision1MaxCallsPerDay: 2,
  ...overrides,
});

const goodBody = {
  answers: {
    waiting_guest: { noul: 0.8, confidence: 0.9 },
    staff_present: { noul: 0.1, confidence: 0.85 },
    passing_by: { noul: 0.2, confidence: 0.7 },
    staff_on_phone: { noul: 0.05, confidence: 0.6 },
  },
  usage: { total_input_tokens: 120 },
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

  it.effect("returns a failed result on HTTP 429 and does not throw", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const result = yield* labeler.evaluate(tinyJpeg, []);
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "http_429");
      }
    }).pipe(
      Effect.provide(
        makeDecision1Labeler(async () => ({
          status: 429,
          headers: { get: () => null },
          text: async () => "rate limited",
        })).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SettingsConfig, baseSettings({ decision1MaxCallsPerMinute: 12 })),
              FaceBlurNoop,
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("enforces the per-day decision1 cap", () =>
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
      Effect.provide(
        makeDecision1Labeler(async () => ({
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(goodBody),
        })).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SettingsConfig, baseSettings({ decision1MaxCallsPerMinute: 12 })),
              FaceBlurNoop,
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("parses noul answers and never puts the api key in the request url", () => {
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
      Effect.provide(
        makeDecision1Labeler(async (url, init) => {
          capture.requestUrl = url;
          expect(init?.body ?? "").not.toContain(secretKey);
          return {
            status: 200,
            headers: { get: () => null },
            text: async () => JSON.stringify(goodBody),
          };
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SettingsConfig, baseSettings({ decision1MaxCallsPerMinute: 12 })),
              FaceBlurNoop,
            ),
          ),
        ),
      ),
    );
  });

  it.effect("gives the timeout reason when the call takes too long", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const fiber = yield* labeler.evaluate(tinyJpeg, []).pipe(Effect.forkChild);
      yield* TestClock.adjust("16 seconds");
      const result = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result, { ok: false, reason: "timeout", latencyMs: 15_000 });
    }).pipe(
      Effect.provide(
        makeDecision1Labeler(() => new Promise(() => {})).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SettingsConfig, baseSettings({ llmTimeoutSeconds: 15 })),
              FaceBlurNoop,
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("gives bad_response for a body that is not JSON", () =>
    Effect.gen(function* () {
      const labeler = yield* Decision1Labeler;
      const result = yield* labeler.evaluate(tinyJpeg, []);
      assert.deepStrictEqual(result, { ok: false, reason: "bad_response", latencyMs: 0 });
    }).pipe(
      Effect.provide(
        makeDecision1Labeler(async () => ({
          status: 200,
          headers: { get: () => null },
          text: async () => "not json",
        })).pipe(
          Layer.provide(
            Layer.mergeAll(Layer.succeed(SettingsConfig, baseSettings()), FaceBlurNoop),
          ),
        ),
      ),
    ),
  );
});
