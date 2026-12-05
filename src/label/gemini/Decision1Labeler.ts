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
import { type PersonBox, trimLlmCallTimes } from "../../core/personFilter.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../../core/rateLimit.ts";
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
  answers: Schema.Record(Schema.String, Schema.Unknown),
  usage: Schema.optional(
    Schema.Struct({
      total_input_tokens: Schema.optional(Schema.Number),
      promptTokenCount: Schema.optional(Schema.Number),
    }),
  ),
});

const decodeResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(DecisionResponseSchema));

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

const decodeNoulAnswer = Schema.decodeUnknownOption(NoulAnswerSchema);

export class Decision1Labeler extends Context.Service<
  Decision1Labeler,
  {
    readonly evaluate: (
      frameJpeg: Uint8Array,
      personBoxes: ReadonlyArray<PersonBox> | undefined,
    ) => Effect.Effect<Decision1Result>;
  }
>()("Decision1Labeler") {}

type Quota = { readonly minute: RateLimitState; readonly day: ReadonlyArray<number> };

export const makeDecision1Labeler = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Decision1Labeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const faceBlur = yield* FaceBlur;
      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.decision1Model ?? DEFAULT_DECISION1_MODEL;
      const endpoint = decisionsUrl(
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com"),
      );
      const timeout = Duration.seconds(settings.llmTimeoutSeconds ?? 15);
      const maxPerMinute = settings.decision1MaxCallsPerMinute ?? 12;
      const maxPerDay = settings.decision1MaxCallsPerDay ?? 500;
      const enabled = enabledDecision1Questions(DEFAULT_DECISION1_QUESTIONS);
      const questionListVersionId = decision1QuestionListVersionId(DEFAULT_DECISION1_QUESTIONS);
      const quotaRef = yield* Ref.make<Quota>({ minute: emptyRateLimitState(), day: [] });

      // One atomic step, so concurrent calls cannot pass the caps.
      const takeQuota = (now: number) =>
        Ref.modify(quotaRef, (quota): readonly [string | undefined, Quota] => {
          const day = trimLlmCallTimes(quota.day, now);
          if (day.length >= maxPerDay) {
            return ["daily_quota", { ...quota, day }];
          }
          const take = tryTake(quota.minute, now, maxPerMinute);
          if (!take.allowed) {
            return ["rate_limited", { minute: take.state, day }];
          }
          return [undefined, { minute: take.state, day: [...day, now] }];
        });

      const post = (body: string) =>
        Effect.tryPromise({
          try: async (signal) => {
            const raw = await fetchImpl(endpoint.href, {
              method: "POST",
              headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
              body,
              signal,
            });
            return { status: raw.status, text: await raw.text() };
          },
          catch: () => "http_failed",
        }).pipe(
          Effect.timeout(timeout),
          Effect.mapError((error) => (Cause.isTimeoutError(error) ? "timeout" : error)),
        );

      const call = (
        frameJpeg: Uint8Array,
        personBoxes: ReadonlyArray<PersonBox> | undefined,
        startedAt: number,
      ): Effect.Effect<Decision1Success, string> =>
        Effect.gen(function* () {
          if (enabled.length === 0) {
            return yield* Effect.fail("no_enabled_questions");
          }
          const refused = yield* takeQuota(startedAt);
          if (refused !== undefined) {
            return yield* Effect.fail(refused);
          }
          const blurred = yield* faceBlur
            .llmFrameJpeg({ frameJpeg, personBoxes })
            .pipe(Effect.mapError((error) => error.reason));
          const response = yield* post(
            JSON.stringify(buildDecision1RequestBody(model, blurred, enabled)),
          );
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(`http_${response.status}`);
          }
          const parsed = yield* decodeResponse(response.text).pipe(
            Effect.mapError(() => "bad_response"),
          );
          const answers: Array<Decision1Answer> = [];
          for (const question of enabled) {
            const answer = decodeNoulAnswer(parsed.answers[question.id]);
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

      // A failure is a result, not an error. Thus the caller always gets a row value.
      const evaluate = (
        frameJpeg: Uint8Array,
        personBoxes: ReadonlyArray<PersonBox> | undefined,
      ): Effect.Effect<Decision1Result> =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          return yield* call(frameJpeg, personBoxes, startedAt).pipe(
            Effect.catch((reason) =>
              Effect.gen(function* () {
                yield* Effect.logWarning({ event: "decision1_eval_failed", reason });
                const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
                return { ok: false, reason, latencyMs } as const;
              }),
            ),
          );
        });

      return { evaluate };
    }),
  );

export const Decision1LabelerLive = makeDecision1Labeler();
