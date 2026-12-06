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
  Schema,
} from "effect";
import { DEFAULT_DECISION1_MODEL, SettingsConfig } from "../../config/Config.ts";
import { buildDecision1Request, type DecisionQuestion } from "../../core/decision1Questions.ts";
import {
  DECISION1_INPUT_USD_PER_MILLION,
  type EvaluationRecord,
  usdFromInputTokens,
} from "../../core/evaluationRecord.ts";
import type { PersonBox } from "../../core/personFilter.ts";
import { FaceBlur } from "../FaceBlur.ts";
import { PersonDetector } from "../PersonDetector.ts";

class Decision1ReplayError extends Data.TaggedError("Decision1ReplayError")<{
  readonly reason: string;
}> {}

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
) => Promise<{ readonly status: number; text(): Promise<string> }>;

const decisionsUrl = (base: URL): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/v1beta/decisions`;
  url.search = "";
  return url;
};

export class Decision1ReplayRunner extends Context.Service<
  Decision1ReplayRunner,
  {
    readonly evaluate: (input: {
      readonly frameJpeg: Uint8Array;
      readonly questions: ReadonlyArray<DecisionQuestion>;
      readonly questionListVersionId: string;
      readonly modelId?: string;
      readonly personBoxes?: ReadonlyArray<PersonBox>;
    }) => Effect.Effect<EvaluationRecord["decision1"], Decision1ReplayError>;
  }
>()("Decision1ReplayRunner") {}

export const makeDecision1ReplayRunner = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Decision1ReplayRunner,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const faceBlur = yield* FaceBlur;
      const detector = yield* PersonDetector;
      const apiKey = Redacted.value(settings.geminiApiKey);
      const defaultModel = settings.decision1Model ?? DEFAULT_DECISION1_MODEL;
      const endpoint = decisionsUrl(
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com"),
      );
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const resolution = settings.decision1ImageResolution ?? "medium";

      const evaluate = (input: {
        readonly frameJpeg: Uint8Array;
        readonly questions: ReadonlyArray<DecisionQuestion>;
        readonly questionListVersionId: string;
        readonly modelId?: string;
        readonly personBoxes?: ReadonlyArray<PersonBox>;
      }) =>
        Effect.gen(function* () {
          if (input.questions.length === 0) {
            return yield* Effect.fail(new Decision1ReplayError({ reason: "no_enabled_questions" }));
          }
          const startedAt = yield* Clock.currentTimeMillis;
          const model = input.modelId ?? defaultModel;
          const personBoxes =
            input.personBoxes ??
            (yield* detector
              .detect(input.frameJpeg)
              .pipe(Effect.catchTag("PersonDetectorError", () => Effect.succeed([]))));
          const blurred = yield* faceBlur
            .llmFrameJpeg({ frameJpeg: input.frameJpeg, personBoxes })
            .pipe(
              Effect.mapError(
                (error) =>
                  new Decision1ReplayError({
                    reason: error._tag === "FaceBlurError" ? error.reason : "face_blur_failed",
                  }),
              ),
            );
          const body = buildDecision1Request({
            model,
            imageBase64: Buffer.from(blurred).toString("base64"),
            questions: input.questions,
            resolution,
          });
          const response = yield* Effect.tryPromise({
            try: async (signal) => {
              const raw = await fetchImpl(endpoint.href, {
                method: "POST",
                headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
                body: JSON.stringify(body),
                signal,
              });
              return { status: raw.status, bodyText: await raw.text() };
            },
            catch: (error) =>
              new Decision1ReplayError({
                reason: error instanceof Error ? error.message : "fetch_failed",
              }),
          }).pipe(
            Effect.timeout(Duration.seconds(timeoutSeconds)),
            Effect.mapError((error) =>
              Cause.isTimeoutError(error) ? new Decision1ReplayError({ reason: "timeout" }) : error,
            ),
          );
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(
              new Decision1ReplayError({
                reason: response.status === 429 ? "rate_limited" : `http_${response.status}`,
              }),
            );
          }
          const parsed = yield* decodeDecision1Response(response.bodyText).pipe(
            Effect.mapError(() => new Decision1ReplayError({ reason: "bad_response" })),
          );
          const answers: Array<{
            readonly questionId: string;
            readonly noul: number;
            readonly confidence: number;
          }> = [];
          for (const question of input.questions) {
            const raw = parsed.answers[question.id];
            const answer = decodeNoulAnswer(raw);
            if (Option.isNone(answer)) {
              return yield* Effect.fail(new Decision1ReplayError({ reason: "missing_answer" }));
            }
            answers.push({ questionId: question.id, ...answer.value });
          }
          const inputTokens =
            parsed.usage?.total_input_tokens ?? parsed.usage?.promptTokenCount ?? 0;
          const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
          return {
            status: "ok",
            latencyMs,
            costUsdEstimate: usdFromInputTokens(inputTokens, DECISION1_INPUT_USD_PER_MILLION),
            modelId: model,
            questionListVersionId: input.questionListVersionId,
            answers,
          } as const;
        });

      return { evaluate };
    }),
  );

export const Decision1ReplayRunnerLive = makeDecision1ReplayRunner();
