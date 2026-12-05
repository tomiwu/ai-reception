import { Buffer } from "node:buffer";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { DEFAULT_DECISION1_QUESTIONS } from "../../src/core/decision1Questions.ts";
import { decision1CostUsd } from "../../src/core/decision1Cost.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import {
  Decision1Labeler,
  buildDecision1RequestBody,
  makeDecision1Labeler,
} from "../../src/label/gemini/Decision1Labeler.ts";
import { type FakeDecision1Server, startFakeDecision1Server } from "./fakeDecision1Server.ts";

const secretKey = "example-gemini-key";
const model = "gemini-decision-1";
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
  telegramChatIds: [111111111],
  tz: "UTC",
  httpPort: 8080,
  logLevel: "info",
  guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
  cropMaxSide: 512,
  geminiApiKey: Redacted.make(secretKey),
  geminiModel: "gemini-flash-lite-latest",
  geminiBaseUrl: new URL(geminiBaseUrl),
  llmTimeoutSeconds: 5,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  decision1Model: model,
  decision1MaxCallsPerMinute: 5,
  decision1MaxCallsPerDay: 100,
  ...overrides,
});

const withDecision1 = (baseUrl: string, overrides: Partial<Settings> = {}) =>
  Effect.provide(
    makeDecision1Labeler().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SettingsConfig, baseSettings(baseUrl, overrides)),
          FaceBlurNoop,
        ),
      ),
    ),
  );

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

describe("Decision1Labeler", () => {
  it("builds a decisions API body with model, image block, and noul questions", () => {
    const body = buildDecision1RequestBody({
      model,
      imageJpeg: tinyJpeg,
      questions: DEFAULT_DECISION1_QUESTIONS,
      resolution: "medium",
    });
    expect(body.model).toBe(model);
    expect(body.input).toHaveLength(1);
    expect(body.input[0]).toMatchObject({
      type: "image",
      mime_type: "image/jpeg",
      resolution: "medium",
    });
    expect(body.input[0]?.data).toBe(Buffer.from(tinyJpeg).toString("base64"));
    expect(body.questions.waiting_guest).toMatchObject({ type: "noul" });
    expect(body.questions.waiting_guest?.instructions).toContain("waiting for service");
    expect(body.questions.waiting_guest?.instructions).toContain("QR stand");
    expect(Object.keys(body.questions).sort()).toEqual(
      ["passing_by", "staff_on_phone", "staff_present", "waiting_guest"].sort(),
    );
    expect(JSON.stringify(body)).not.toContain("generateContent");
  });

  it.effect("sends only enabled question ids in one request", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: {
              answers: {
                waiting_guest: { noul: 0.7, confidence: 0.8 },
                staff_present: { noul: 0.2, confidence: 0.8 },
              },
              usage: { total_input_tokens: 1200, total_output_tokens: 0 },
            },
          },
        ]);
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        assert.isTrue(outcome.ok);
        expect(fake.requests).toHaveLength(1);
        const sent = JSON.parse(fake.requests[0]?.body ?? "{}") as {
          questions: Record<string, unknown>;
        };
        expect(Object.keys(sent.questions).sort()).toEqual(["staff_present", "waiting_guest"]);
        expect(outcome.answers).toHaveLength(2);
        expect(fake.requests[0]?.url).toContain("/v1beta/decisions");
      }).pipe(
        withDecision1(fake.baseUrl, {
          decision1Questions: [
            {
              id: "waiting_guest",
              text: "Is a person waiting for service at the reception counter?",
              enabled: true,
              role: "alert_gate",
            },
            {
              id: "staff_present",
              text: "Is a staff member at the desk behind the counter?",
              enabled: true,
              role: "alert_gate",
            },
            {
              id: "passing_by",
              text: "Passing only?",
              enabled: false,
              role: "info",
            },
          ],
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

  it.effect("returns failure on HTTP 429 and does not throw", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([{ kind: "json", status: 429, body: { error: "quota" } }]);
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(outcome.reason).toBe("rate_limited_remote");
        }
      }).pipe(withDecision1(fake.baseUrl)),
    ),
  );

  it.effect("returns failure on HTTP 400 and does not throw", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([{ kind: "json", status: 400, body: { error: "safety" } }]);
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        expect(outcome).toEqual({ ok: false, reason: "bad_request" });
      }).pipe(withDecision1(fake.baseUrl)),
    ),
  );

  it.effect("returns noul, confidence, latency, tokens, and cost per answer", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: {
              answers: goodAnswers,
              usage: { total_input_tokens: 2000, total_output_tokens: 0 },
            },
          },
        ]);
        yield* TestClock.adjust("10 millis");
        const decision1 = yield* Decision1Labeler;
        const outcome = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        assert.isTrue(outcome.ok);
        const expectedCost = decision1CostUsd(2000);
        for (const answer of outcome.answers) {
          expect(answer.noul).toBeGreaterThanOrEqual(0.01);
          expect(answer.noul).toBeLessThanOrEqual(0.99);
          expect(answer.inputTokens).toBe(2000);
          expect(answer.costUsd).toBeCloseTo(expectedCost, 8);
          expect(answer.latencyMs).toBeGreaterThanOrEqual(0);
        }
        expect(outcome.model).toBe(model);
      }).pipe(withDecision1(fake.baseUrl)),
    ),
  );

  it.effect("enforces per-minute rate limit", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        const script = {
          kind: "json" as const,
          status: 200,
          body: { answers: goodAnswers, usage: { total_input_tokens: 10 } },
        };
        fake.setScripts([script, script, script, script, script, script]);
        const decision1 = yield* Decision1Labeler;
        for (let index = 0; index < 5; index += 1) {
          const ok = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
          expect(ok.ok).toBe(true);
        }
        const blocked = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        expect(blocked).toEqual({ ok: false, reason: "rate_limited" });
        expect(fake.requests.length).toBe(5);
      }).pipe(withDecision1(fake.baseUrl, { decision1MaxCallsPerMinute: 5 })),
    ),
  );

  it.effect("enforces per-day call cap separately from the Gemini budget setting", () =>
    withFake((fake) =>
      Effect.gen(function* () {
        fake.setScripts([
          {
            kind: "json",
            status: 200,
            body: {
              answers: { waiting_guest: { noul: 0.5, confidence: 0.5 } },
              usage: { total_input_tokens: 1 },
            },
          },
        ]);
        const decision1 = yield* Decision1Labeler;
        const first = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        expect(first.ok).toBe(true);
        const second = yield* decision1.labelBlurredImage({ jpeg: tinyJpeg, faceBlurred: true });
        expect(second).toEqual({ ok: false, reason: "daily_quota" });
        expect(fake.requests).toHaveLength(1);
      }).pipe(
        withDecision1(fake.baseUrl, {
          decision1MaxCallsPerDay: 1,
          llmMaxCallsPerDay: 10_000,
          decision1Questions: [
            {
              id: "waiting_guest",
              text: "Is a person waiting for service at the reception counter?",
              enabled: true,
              role: "alert_gate",
            },
          ],
        }),
      ),
    ),
  );
});
