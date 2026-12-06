import { Buffer } from "node:buffer";
import {
  Cause,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { DEFAULT_DECISION1_MODEL, SettingsConfig } from "../../config/Config.ts";
import { LiveOperatorSettings } from "../../config/LiveOperatorSettings.ts";
import { decision1CostUsd } from "../../core/decision1Cost.ts";
import {
  buildDecision1Request,
  DEFAULT_DECISION1_QUESTIONS,
  decision1QuestionListVersionId,
  type DecisionQuestion,
} from "../../core/decision1Questions.ts";
import {
  DECISION1_INPUT_USD_PER_MILLION,
  usdFromInputTokens,
} from "../../core/evaluationRecord.ts";
import { type PersonBox, trimLlmCallTimes } from "../../core/personFilter.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../../core/rateLimit.ts";
import { FaceBlur, type LlmCropInput } from "../FaceBlur.ts";

export type Decision1EvalAnswer = {
  readonly questionId: string;
  readonly noul: number;
  readonly confidence: number;
};

export type Decision1Success = {
  readonly ok: true;
  readonly modelId: string;
  readonly questionListVersionId: string;
  readonly answers: ReadonlyArray<Decision1EvalAnswer>;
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

class Decision1CallError extends Data.TaggedError("Decision1CallError")<{
  readonly reason: string;
}> {}

const callError = (reason: string) => new Decision1CallError({ reason });

const NoulAnswerSchema = Schema.Struct({
  noul: Schema.Finite,
  confidence: Schema.Finite,
});

const decodeNoulAnswer = Schema.decodeUnknownOption(NoulAnswerSchema);

const decodeDecision1Response = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      answers: Schema.Record(
        Schema.String,
        Schema.Struct({ noul: Schema.Number, confidence: Schema.Number }),
      ),
      usage: Schema.optional(
        Schema.Struct({
          total_input_tokens: Schema.optional(Schema.Number),
          promptTokenCount: Schema.optional(Schema.Number),
        }),
      ),
    }),
  ),
);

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
  text(): Promise<string>;
}>;

const decisionsUrl = (base: URL): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/v1beta/decisions`;
  url.search = "";
  return url;
};

export const buildDecision1RequestBody = (
  model: string,
  frameJpeg: Uint8Array,
  questions: ReadonlyArray<DecisionQuestion>,
): unknown =>
  buildDecision1Request({
    model,
    imageBase64: Buffer.from(frameJpeg).toString("base64"),
    questions,
    resolution: "medium",
  });

const mapFetchError = (error: unknown): Decision1CallError =>
  callError(
    error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
      ? "timeout"
      : "http_error",
  );

const failed = (reason: string): Effect.Effect<Decision1LabelOutcome> =>
  Effect.logWarning({ event: "decision1_call_failed", reason }).pipe(
    Effect.as<Decision1LabelOutcome>({ ok: false, reason }),
  );

const httpErrorReason = (status: number): string =>
  status === 429 ? "rate_limited_remote" : status === 400 ? "bad_request" : `http_${status}`;

const evalHttpReason = (status: number): string => `http_${status}`;

export class Decision1Labeler extends Context.Service<
  Decision1Labeler,
  {
    readonly evaluate: (
      frameJpeg: Uint8Array,
      personBoxes: ReadonlyArray<PersonBox> | undefined,
    ) => Effect.Effect<Decision1Result>;
    readonly labelBlurredImage: (
      image: Decision1BlurredImage,
    ) => Effect.Effect<Decision1LabelOutcome>;
    readonly labelFromFrame: (input: LlmCropInput) => Effect.Effect<Decision1LabelOutcome>;
  }
>()("Decision1Labeler") {}

type CallBudget = {
  readonly rateLimit: RateLimitState;
  readonly callTimes: ReadonlyArray<number>;
};

export const makeDecision1Labeler = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Decision1Labeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const liveOperator = yield* LiveOperatorSettings;
      const faceBlur = yield* FaceBlur;
      const budgetRef = yield* Ref.make<CallBudget>({
        rateLimit: emptyRateLimitState(),
        callTimes: [],
      });

      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.decision1Model ?? DEFAULT_DECISION1_MODEL;
      const endpoint = decisionsUrl(
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com"),
      );
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const maxCallsPerMinute = settings.decision1MaxCallsPerMinute ?? 30;
      const maxCallsPerDay = settings.decision1MaxCallsPerDay ?? 10_000;
      const resolution = settings.decision1ImageResolution ?? "medium";
      const readQuestions = () =>
        liveOperator
          .snapshot()
          .pipe(
            Effect.map((operator) => operator.decision1Questions ?? DEFAULT_DECISION1_QUESTIONS),
          );

      const takeCall = (budget: CallBudget, now: number): [string | undefined, CallBudget] => {
        const callTimes = trimLlmCallTimes(budget.callTimes, now);
        if (callTimes.length >= maxCallsPerDay) {
          return ["daily_quota", budget];
        }
        const take = tryTake(budget.rateLimit, now, maxCallsPerMinute);
        if (!take.allowed) {
          return ["rate_limited", budget];
        }
        return [undefined, { rateLimit: take.state, callTimes: [...callTimes, now] }];
      };

      const post = (body: string) =>
        Effect.tryPromise({
          try: async (signal) => {
            const raw = await fetchImpl(endpoint.href, {
              method: "POST",
              headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
              body,
              signal,
            });
            return { status: raw.status, bodyText: await raw.text() };
          },
          catch: mapFetchError,
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(timeoutSeconds),
            orElse: () => Effect.fail(callError("timeout")),
          }),
        );

      const callApi = (imageJpeg: Uint8Array) =>
        Effect.gen(function* () {
          const allQuestions = yield* readQuestions();
          const enabled = allQuestions.filter((question) => question.enabled);
          if (enabled.length === 0) {
            return yield* Effect.fail(callError("no_enabled_questions"));
          }
          const now = yield* Clock.currentTimeMillis;
          const refused = yield* Ref.modify(budgetRef, (budget) => takeCall(budget, now));
          if (refused !== undefined) {
            return yield* Effect.fail(callError(refused));
          }

          const startedAt = yield* Clock.currentTimeMillis;
          const body = buildDecision1Request({
            model,
            imageBase64: Buffer.from(imageJpeg).toString("base64"),
            questions: enabled,
            resolution,
          });
          const response = yield* post(JSON.stringify(body));
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(callError(httpErrorReason(response.status)));
          }
          const parsed = yield* decodeDecision1Response(response.bodyText).pipe(
            Effect.mapError(() => callError("bad_response")),
          );
          const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
          const inputTokens = parsed.usage?.total_input_tokens ?? 0;
          const costUsd = decision1CostUsd(inputTokens);

          const answers: Array<Decision1Answer> = [];
          for (const { id } of enabled) {
            const entry = parsed.answers[id];
            if (entry === undefined) {
              return yield* Effect.fail(callError("missing_answer"));
            }
            answers.push({
              id,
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
            questionIds: answers.map((answer) => answer.id),
            inputTokens,
            latencyMs,
          });
          const success: Decision1LabelSuccess = { ok: true, answers, model };
          return success;
        }).pipe(
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            return failed(error instanceof Decision1CallError ? error.reason : "unexpected");
          }),
        );

      const callEvaluate = (
        imageJpeg: Uint8Array,
        startedAt: number,
      ): Effect.Effect<Decision1Success, string> =>
        Effect.gen(function* () {
          const allQuestions = yield* readQuestions();
          const enabled = allQuestions.filter((question) => question.enabled);
          const questionListVersionId = decision1QuestionListVersionId(allQuestions);
          if (enabled.length === 0) {
            return yield* Effect.fail("no_enabled_questions");
          }
          const now = yield* Clock.currentTimeMillis;
          const refused = yield* Ref.modify(budgetRef, (budget) => takeCall(budget, now));
          if (refused !== undefined) {
            return yield* Effect.fail(refused);
          }

          const body = buildDecision1Request({
            model,
            imageBase64: Buffer.from(imageJpeg).toString("base64"),
            questions: enabled,
            resolution,
          });
          const response = yield* post(JSON.stringify(body)).pipe(
            Effect.mapError((error) =>
              error instanceof Decision1CallError ? error.reason : "unexpected",
            ),
          );
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(evalHttpReason(response.status));
          }
          const parsed = yield* decodeDecision1Response(response.bodyText).pipe(
            Effect.mapError(() => "bad_response"),
          );
          const answers: Array<Decision1EvalAnswer> = [];
          for (const question of enabled) {
            const raw = parsed.answers[question.id];
            const answer = decodeNoulAnswer(raw);
            if (Option.isNone(answer)) {
              return yield* Effect.fail("missing_answer");
            }
            answers.push({ questionId: question.id, ...answer.value });
          }
          const inputTokens =
            parsed.usage?.total_input_tokens ?? parsed.usage?.promptTokenCount ?? 0;
          return {
            ok: true,
            modelId: model,
            questionListVersionId,
            answers,
            latencyMs: (yield* Clock.currentTimeMillis) - startedAt,
            inputTokens,
            costUsdEstimate: usdFromInputTokens(inputTokens, DECISION1_INPUT_USD_PER_MILLION),
          } as const;
        });

      const evaluateFailure = (startedAt: number, reason: string) =>
        Effect.gen(function* () {
          yield* Effect.logWarning({ event: "decision1_eval_failed", reason });
          const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
          return { ok: false, reason, latencyMs } as const;
        });

      const evaluate = (
        frameJpeg: Uint8Array,
        personBoxes: ReadonlyArray<PersonBox> | undefined,
      ): Effect.Effect<Decision1Result> =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          return yield* faceBlur.llmFrameJpeg({ frameJpeg, personBoxes }).pipe(
            Effect.matchEffect({
              onFailure: (error) => evaluateFailure(startedAt, error.reason),
              onSuccess: (blurred) =>
                callEvaluate(blurred, startedAt).pipe(
                  Effect.catch((reason) => evaluateFailure(startedAt, reason)),
                ),
            }),
          );
        });

      const labelBlurredImage = (
        image: Decision1BlurredImage,
      ): Effect.Effect<Decision1LabelOutcome> =>
        image.faceBlurred ? callApi(image.jpeg) : failed("face_blur_required");

      const labelFromFrame = (input: LlmCropInput) =>
        faceBlur.llmFrameJpeg(input).pipe(
          Effect.matchEffect({
            onFailure: () => failed("face_blur_failed"),
            onSuccess: (jpeg) => labelBlurredImage({ jpeg, faceBlurred: true }),
          }),
        );

      return { evaluate, labelBlurredImage, labelFromFrame };
    }),
  );

export const Decision1LabelerLive = makeDecision1Labeler();
