import { Buffer } from "node:buffer";
import {
  Cause,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { SettingsConfig } from "../../config/Config.ts";
import { decision1CostUsd } from "../../core/decision1Cost.ts";
import {
  buildDecision1Request,
  DEFAULT_DECISION1_QUESTIONS,
} from "../../core/decision1Questions.ts";
import { trimLlmCallTimes } from "../../core/personFilter.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../../core/rateLimit.ts";
import { FaceBlur, type LlmCropInput } from "../FaceBlur.ts";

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

const decodeDecision1Response = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      answers: Schema.Record(
        Schema.String,
        Schema.Struct({ noul: Schema.Number, confidence: Schema.Number }),
      ),
      usage: Schema.optional(Schema.Struct({ total_input_tokens: Schema.optional(Schema.Number) })),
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

const mapFetchError = (error: unknown): Decision1CallError =>
  callError(
    error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
      ? "timeout"
      : "http_error",
  );

// Logs the reason and gives a failed outcome. The caller never sees an error.
const failed = (reason: string): Effect.Effect<Decision1LabelOutcome> =>
  Effect.logWarning({ event: "decision1_call_failed", reason }).pipe(
    Effect.as<Decision1LabelOutcome>({ ok: false, reason }),
  );

const httpErrorReason = (status: number): string =>
  status === 429 ? "rate_limited_remote" : status === 400 ? "bad_request" : `http_${status}`;

// Asks the yes/no questions about one face-blurred image.
// Never fails: an error gives { ok: false, reason }, so the live path does not stop.
export class Decision1Labeler extends Context.Service<
  Decision1Labeler,
  {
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
      const faceBlur = yield* FaceBlur;
      const budgetRef = yield* Ref.make<CallBudget>({
        rateLimit: emptyRateLimitState(),
        callTimes: [],
      });

      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.decision1Model ?? "gemini-decision-1";
      const endpoint = decisionsUrl(
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com"),
      );
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const maxCallsPerMinute = settings.decision1MaxCallsPerMinute ?? 30;
      const maxCallsPerDay = settings.decision1MaxCallsPerDay ?? 10_000;
      const resolution = settings.decision1ImageResolution ?? "medium";
      const enabled = (settings.decision1Questions ?? DEFAULT_DECISION1_QUESTIONS).filter(
        (question) => question.enabled,
      );

      // Takes one call from the day cap and the minute cap. Gives a reason when no call is free.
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

      return { labelBlurredImage, labelFromFrame };
    }),
  );

export const Decision1LabelerLive = makeDecision1Labeler();
