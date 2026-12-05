import { Buffer } from "node:buffer";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { SettingsConfig } from "../../config/Config.ts";
import { decision1CostUsd } from "../../core/decision1Cost.ts";
import {
  buildDecision1Request,
  type DecisionQuestion,
  DEFAULT_DECISION1_QUESTIONS,
  enabledDecision1Questions,
  type Decision1ImageResolution,
} from "../../core/decision1Questions.ts";
import { emptyRateLimitState, tryTake } from "../../core/rateLimit.ts";
import { trimLlmCallTimes } from "../../core/personFilter.ts";
import type { LlmCropInput } from "../FaceBlur.ts";
import { FaceBlur } from "../FaceBlur.ts";

export type Decision1Answer = {
  readonly id: string;
  readonly noul: number;
  readonly confidence: number;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly costUsd: number;
};

export type Decision1LabelSuccess = {
  readonly ok: true;
  readonly answers: ReadonlyArray<Decision1Answer>;
  readonly model: string;
};

export type Decision1LabelFailure = {
  readonly ok: false;
  readonly reason: string;
};

export type Decision1LabelOutcome = Decision1LabelSuccess | Decision1LabelFailure;

export type Decision1BlurredImage = {
  readonly jpeg: Uint8Array;
  readonly faceBlurred: true;
};

const NoulAnswerSchema = Schema.Struct({
  noul: Schema.Number,
  confidence: Schema.Number,
});

const Decision1ResponseSchema = Schema.Struct({
  answers: Schema.Record(Schema.String, NoulAnswerSchema),
  usage: Schema.optional(
    Schema.Struct({
      total_input_tokens: Schema.optional(Schema.Number),
      total_output_tokens: Schema.optional(Schema.Number),
    }),
  ),
});

const decodeDecision1Response = Schema.decodeUnknownEffect(Decision1ResponseSchema);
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
  status: number;
  text(): Promise<string>;
}>;

const decisionsUrl = (base: URL): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/v1beta/decisions`;
  url.search = "";
  return url;
};

const failure = (reason: string): Decision1LabelFailure => ({ ok: false, reason });

const mapFetchError = (error: unknown): string =>
  error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
    ? "timeout"
    : "http_error";

export const buildDecision1RequestBody = (input: {
  readonly model: string;
  readonly imageJpeg: Uint8Array;
  readonly questions: ReadonlyArray<DecisionQuestion>;
  readonly resolution: Decision1ImageResolution;
}): ReturnType<typeof buildDecision1Request> =>
  buildDecision1Request({
    model: input.model,
    imageBase64: Buffer.from(input.imageJpeg).toString("base64"),
    questions: input.questions,
    resolution: input.resolution,
  });

export class Decision1Labeler extends Context.Service<
  Decision1Labeler,
  {
    readonly labelBlurredImage: (
      image: Decision1BlurredImage,
    ) => Effect.Effect<Decision1LabelOutcome>;
    readonly labelFromFrame: (input: LlmCropInput) => Effect.Effect<Decision1LabelOutcome>;
  }
>()("Decision1Labeler") {}

type AdapterState = {
  readonly rateLimit: ReturnType<typeof emptyRateLimitState>;
  readonly callTimes: ReadonlyArray<number>;
};

export const makeDecision1Labeler = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Decision1Labeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const faceBlur = yield* FaceBlur;
      const stateRef = yield* Ref.make<AdapterState>({
        rateLimit: emptyRateLimitState(),
        callTimes: [],
      });

      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.decision1Model ?? "gemini-decision-1";
      const baseUrl =
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com");
      const endpoint = decisionsUrl(baseUrl);
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const maxCallsPerMinute = settings.decision1MaxCallsPerMinute ?? 30;
      const maxCallsPerDay = settings.decision1MaxCallsPerDay ?? 10_000;
      const resolution = settings.decision1ImageResolution ?? "medium";
      const questions = settings.decision1Questions ?? DEFAULT_DECISION1_QUESTIONS;

      const callApi = (imageJpeg: Uint8Array) =>
        Effect.gen(function* () {
          const enabled = enabledDecision1Questions(questions);
          if (enabled.length === 0) {
            return failure("no_enabled_questions");
          }

          const now = yield* Clock.currentTimeMillis;
          const state = yield* Ref.get(stateRef);
          const callTimes = trimLlmCallTimes(state.callTimes, now);
          if (callTimes.length >= maxCallsPerDay) {
            yield* Effect.logWarning({
              event: "decision1_daily_quota",
              calls24h: callTimes.length,
            });
            return failure("daily_quota");
          }

          const take = tryTake(state.rateLimit, now, maxCallsPerMinute);
          if (!take.allowed) {
            yield* Effect.logWarning({ event: "decision1_rate_limited" });
            return failure("rate_limited");
          }

          yield* Ref.set(stateRef, { rateLimit: take.state, callTimes: [...callTimes, now] });

          const startedAt = yield* Clock.currentTimeMillis;
          const body = JSON.stringify(
            buildDecision1RequestBody({ model, imageJpeg, questions, resolution }),
          );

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
              return { status: raw.status, bodyText: await raw.text() };
            },
            catch: (error) => mapFetchError(error),
          }).pipe(
            Effect.timeout(Duration.seconds(timeoutSeconds)),
            Effect.matchEffect({
              onFailure: (error) => {
                const reason =
                  typeof error === "string"
                    ? error
                    : Cause.isTimeoutError(error)
                      ? "timeout"
                      : "http_error";
                return Effect.gen(function* () {
                  yield* Effect.logWarning({ event: "decision1_call_failed", reason });
                  return failure(reason);
                });
              },
              onSuccess: (value) => Effect.succeed(value),
            }),
          );

          if (!("status" in response)) {
            return response;
          }

          if (response.status === 429) {
            yield* Effect.logWarning({ event: "decision1_http_429" });
            return failure("rate_limited_remote");
          }

          if (response.status === 400) {
            yield* Effect.logWarning({ event: "decision1_http_400" });
            return failure("bad_request");
          }

          if (response.status < 200 || response.status >= 300) {
            yield* Effect.logWarning({ event: "decision1_http_error", status: response.status });
            return failure(`http_${response.status}`);
          }

          const jsonOption = yield* decodeJson(response.bodyText).pipe(Effect.option);
          if (Option.isNone(jsonOption)) {
            yield* Effect.logWarning({ event: "decision1_bad_json" });
            return failure("bad_response");
          }

          const parsedOption = yield* decodeDecision1Response(jsonOption.value).pipe(Effect.option);
          if (Option.isNone(parsedOption)) {
            yield* Effect.logWarning({ event: "decision1_bad_shape" });
            return failure("bad_response");
          }

          const parsed = parsedOption.value;
          const finishedAt = yield* Clock.currentTimeMillis;
          const latencyMs = finishedAt - startedAt;
          const inputTokens = parsed.usage?.total_input_tokens ?? 0;
          const costUsd = decision1CostUsd(inputTokens);

          const answers: Array<Decision1Answer> = [];
          for (const question of enabled) {
            const entry = parsed.answers[question.id];
            if (entry === undefined) {
              yield* Effect.logWarning({
                event: "decision1_missing_answer",
                questionId: question.id,
              });
              return failure("missing_answer");
            }
            answers.push({
              id: question.id,
              noul: entry.noul,
              confidence: entry.confidence,
              latencyMs,
              inputTokens,
              costUsd,
            });
          }

          yield* Effect.logDebug({
            event: "decision1_label",
            model,
            questionIds: enabled.map((item) => item.id),
            inputTokens,
            latencyMs,
          });

          return { ok: true as const, answers, model };
        }).pipe(Effect.catchCause(() => Effect.succeed(failure("unexpected"))));

      const labelBlurredImage = (image: Decision1BlurredImage) =>
        image.faceBlurred ? callApi(image.jpeg) : Effect.succeed(failure("face_blur_required"));

      const labelFromFrame = (input: LlmCropInput) =>
        faceBlur.llmFrameJpeg(input).pipe(
          Effect.matchEffect({
            onFailure: () => Effect.succeed(failure("face_blur_failed")),
            onSuccess: (jpeg) => labelBlurredImage({ jpeg, faceBlurred: true }),
          }),
        );

      return { labelBlurredImage, labelFromFrame };
    }),
  );

export const Decision1LabelerLive = makeDecision1Labeler();
