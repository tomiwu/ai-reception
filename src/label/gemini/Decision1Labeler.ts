import { Buffer } from "node:buffer";
import { Cause, Clock, Context, Duration, Effect, Layer, Redacted, Ref, Schema } from "effect";
import { DEFAULT_DECISION1_MODEL, SettingsConfig } from "../../config/Config.ts";
import {
  DEFAULT_DECISION1_QUESTIONS,
  decision1QuestionListVersionId,
  type Decision1Question,
  enabledDecision1Questions,
} from "../../core/decision1Questions.ts";
import {
  DECISION1_INPUT_USD_PER_MILLION,
  usdFromInputTokens,
} from "../../core/evaluationRecord.ts";
import type { PersonBox } from "../../core/personFilter.ts";
import { trimLlmCallTimes } from "../../core/personFilter.ts";
import { emptyRateLimitState, tryTake } from "../../core/rateLimit.ts";
import { FaceBlur } from "../FaceBlur.ts";

export type Decision1Answer = {
  readonly questionId: string;
  readonly noul: number;
  readonly confidence: number;
};

export type Decision1Success = {
  readonly ok: true;
  readonly modelId: string;
  readonly questionListVersionId: string;
  readonly answers: ReadonlyArray<Decision1Answer>;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly costUsdEstimate: number;
};

export type Decision1Failure = {
  readonly ok: false;
  readonly reason: string;
  readonly latencyMs?: number;
};

export type Decision1Result = Decision1Success | Decision1Failure;

const NoulAnswerSchema = Schema.Struct({
  noul: Schema.Finite,
  confidence: Schema.Finite,
});

const DecisionResponseSchema = Schema.Struct({
  answers: Schema.Unknown,
  usage: Schema.optional(
    Schema.Struct({
      total_input_tokens: Schema.optional(Schema.Number),
      promptTokenCount: Schema.optional(Schema.Number),
    }),
  ),
});

const decodeResponse = Schema.decodeUnknownEffect(DecisionResponseSchema);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

type FetchLike = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const decisionsUrl = (base: URL): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/v1beta/decisions`;
  url.search = "";
  return url;
};

const questionsForApi = (questions: ReadonlyArray<Decision1Question>): Record<string, unknown> => {
  const map: Record<string, unknown> = {};
  for (const question of questions) {
    const entry: Record<string, unknown> = {
      type: "noul",
      instructions: question.text,
    };
    if (question.trueDescription !== undefined || question.falseDescription !== undefined) {
      entry.criteria = {
        ...(question.trueDescription === undefined
          ? {}
          : { true_description: question.trueDescription }),
        ...(question.falseDescription === undefined
          ? {}
          : { false_description: question.falseDescription }),
      };
    }
    map[question.id] = entry;
  }
  return map;
};

export const buildDecision1RequestBody = (
  model: string,
  frameJpeg: Uint8Array,
  questions: ReadonlyArray<Decision1Question>,
): unknown => ({
  model,
  input: [
    {
      type: "image",
      data: Buffer.from(frameJpeg).toString("base64"),
      mime_type: "image/jpeg",
      resolution: "medium",
    },
  ],
  questions: questionsForApi(questions),
});

const decodeNoulAnswer = (value: unknown) =>
  Schema.decodeUnknownEffect(NoulAnswerSchema)(value).pipe(
    Effect.mapError(() => "bad_answer" as const),
  );

export class Decision1Labeler extends Context.Service<
  Decision1Labeler,
  {
    readonly evaluate: (
      frameJpeg: Uint8Array,
      personBoxes: ReadonlyArray<PersonBox> | undefined,
    ) => Effect.Effect<Decision1Result>;
  }
>()("Decision1Labeler") {}

export const makeDecision1Labeler = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Decision1Labeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const faceBlur = yield* FaceBlur;
      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.decision1Model ?? DEFAULT_DECISION1_MODEL;
      const baseUrl =
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com");
      const endpoint = decisionsUrl(baseUrl);
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const maxPerMinute = settings.decision1MaxCallsPerMinute ?? 12;
      const maxPerDay = settings.decision1MaxCallsPerDay ?? 500;
      const questions = DEFAULT_DECISION1_QUESTIONS;
      const enabled = enabledDecision1Questions(questions);
      const questionListVersionId = decision1QuestionListVersionId(questions);
      const rateRef = yield* Ref.make(emptyRateLimitState());
      const callTimesRef = yield* Ref.make<ReadonlyArray<number>>([]);

      const evaluate = (
        frameJpeg: Uint8Array,
        personBoxes: ReadonlyArray<PersonBox> | undefined,
      ): Effect.Effect<Decision1Result> =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          if (enabled.length === 0) {
            return { ok: false, reason: "no_enabled_questions", latencyMs: 0 } as const;
          }
          const now = startedAt;
          const dayTimes = trimLlmCallTimes(yield* Ref.get(callTimesRef), now);
          if (dayTimes.length >= maxPerDay) {
            return { ok: false, reason: "daily_quota", latencyMs: 0 } as const;
          }
          const take = tryTake(yield* Ref.get(rateRef), now, maxPerMinute);
          if (!take.allowed) {
            return { ok: false, reason: "rate_limited", latencyMs: 0 } as const;
          }
          yield* Ref.set(rateRef, take.state);

          const blurred = yield* faceBlur.llmFrameJpeg({ frameJpeg, personBoxes }).pipe(
            Effect.match({
              onFailure: (error) => ({ _tag: "Fail" as const, reason: error.reason }),
              onSuccess: (jpeg) => ({ _tag: "Ok" as const, jpeg }),
            }),
          );
          if (blurred._tag === "Fail") {
            return {
              ok: false,
              reason: blurred.reason,
              latencyMs: (yield* Clock.currentTimeMillis) - startedAt,
            } as const;
          }

          yield* Ref.set(callTimesRef, [...dayTimes, now]);
          const body = JSON.stringify(buildDecision1RequestBody(model, blurred.jpeg, enabled));
          const response = yield* Effect.tryPromise({
            try: async (signal) => {
              const raw = await fetchImpl(endpoint.href, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-goog-api-key": apiKey,
                },
                body,
                signal,
              });
              return {
                status: raw.status,
                headers: raw.headers,
                text: await raw.text(),
              };
            },
            catch: (error) =>
              error instanceof Error &&
              (error.name === "AbortError" || error.name === "TimeoutError")
                ? "timeout"
                : "http_failed",
          }).pipe(
            Effect.timeout(Duration.seconds(timeoutSeconds)),
            Effect.catch((error) =>
              Effect.succeed(
                Cause.isTimeoutError(error) || error === "timeout"
                  ? ({ status: 0, headers: { get: () => null }, text: "timeout" } as const)
                  : ({ status: 0, headers: { get: () => null }, text: String(error) } as const),
              ),
            ),
          );

          const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
          if (response.status === 429) {
            yield* Effect.logWarning({ event: "decision1_failed", reason: "http_429" });
            return { ok: false, reason: "http_429", latencyMs } as const;
          }
          if (response.status < 200 || response.status >= 300) {
            yield* Effect.logWarning({
              event: "decision1_failed",
              status: response.status,
              reason: response.text.slice(0, 120),
            });
            return {
              ok: false,
              reason: response.status === 400 ? "http_400" : `http_${response.status}`,
              latencyMs,
            } as const;
          }

          const json = yield* decodeJson(response.text).pipe(
            Effect.mapError(() => "bad_json" as const),
            Effect.match({
              onFailure: () => ({ _tag: "Fail" as const, reason: "bad_response" as const }),
              onSuccess: (value) => ({ _tag: "Ok" as const, value }),
            }),
          );
          if (json._tag === "Fail") {
            return { ok: false, reason: json.reason, latencyMs } as const;
          }
          const parsed = yield* decodeResponse(json.value).pipe(
            Effect.mapError(() => "bad_response" as const),
            Effect.match({
              onFailure: () => ({ _tag: "Fail" as const, reason: "bad_response" as const }),
              onSuccess: (value) => ({ _tag: "Ok" as const, value }),
            }),
          );
          if (parsed._tag === "Fail") {
            return { ok: false, reason: parsed.reason, latencyMs } as const;
          }
          if (typeof parsed.value.answers !== "object" || parsed.value.answers === null) {
            return { ok: false, reason: "bad_response", latencyMs } as const;
          }
          const answersMap = parsed.value.answers as Record<string, unknown>;

          const answers: Array<Decision1Answer> = [];
          for (const question of enabled) {
            const answer = yield* decodeNoulAnswer(answersMap[question.id]).pipe(
              Effect.match({
                onFailure: () => ({ _tag: "Fail" as const }),
                onSuccess: (value) => ({ _tag: "Ok" as const, value }),
              }),
            );
            if (answer._tag === "Fail") {
              return { ok: false, reason: "missing_answer", latencyMs } as const;
            }
            answers.push({
              questionId: question.id,
              noul: answer.value.noul,
              confidence: answer.value.confidence,
            });
          }
          const inputTokens =
            parsed.value.usage?.total_input_tokens ?? parsed.value.usage?.promptTokenCount ?? 0;
          return {
            ok: true,
            modelId: model,
            questionListVersionId,
            answers,
            latencyMs,
            inputTokens,
            costUsdEstimate: usdFromInputTokens(inputTokens, DECISION1_INPUT_USD_PER_MILLION),
          } as const;
        }).pipe(
          Effect.tap((result) =>
            result.ok
              ? Effect.void
              : Effect.logWarning({ event: "decision1_eval_failed", reason: result.reason }),
          ),
        );

      return { evaluate };
    }),
  );

export const Decision1LabelerLive = makeDecision1Labeler();
