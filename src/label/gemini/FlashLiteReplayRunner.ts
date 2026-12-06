import { Buffer } from "node:buffer";
import { Cause, Clock, Context, Data, Duration, Effect, Layer, Redacted, Schema } from "effect";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_THINKING_LEVEL,
  SettingsConfig,
} from "../../config/Config.ts";
import { flashLiteCostEstimate, type EvaluationRecord } from "../../core/evaluationRecord.ts";
import { configuredZones } from "../../core/zones.ts";
import { ImageOps } from "../../frames/ImageOps.ts";
import { FaceBlur } from "../FaceBlur.ts";
import { PersonDetector } from "../PersonDetector.ts";
import { responseSchemaForApi } from "./GeminiLabelerShared.ts";

class FlashLiteReplayError extends Data.TaggedError("FlashLiteReplayError")<{
  readonly reason: string;
}> {}

const LlmZoneEntrySchema = Schema.Struct({
  zone: Schema.Literals(["guest", "staff"] as const),
  persons: Schema.Int,
  confidence: Schema.Finite,
});

const generateUrl = (base: URL, model: string): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/v1beta/models/${model}:generateContent`;
  url.search = "";
  return url;
};

type FetchLike = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly status: number; text(): Promise<string> }>;

export class FlashLiteReplayRunner extends Context.Service<
  FlashLiteReplayRunner,
  {
    readonly evaluate: (input: {
      readonly frameJpeg: Uint8Array;
      readonly instruction: string;
      readonly promptVersionId: string;
      readonly modelId?: string;
    }) => Effect.Effect<EvaluationRecord["flashLite"], FlashLiteReplayError>;
  }
>()("FlashLiteReplayRunner") {}

const buildBody = (
  instruction: string,
  crops: ReadonlyArray<{ readonly zone: string; readonly jpeg: Uint8Array }>,
  thinkingLevel: string,
) => {
  const parts: Array<Record<string, unknown>> = [{ text: instruction }];
  for (const crop of crops) {
    parts.push({ text: `zone: ${crop.zone}` });
    parts.push({
      inline_data: {
        mime_type: "image/jpeg",
        data: Buffer.from(crop.jpeg).toString("base64"),
      },
    });
  }
  return {
    contents: [{ parts }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: responseSchemaForApi,
      thinkingConfig: { thinkingLevel },
    },
  };
};

export const makeFlashLiteReplayRunner = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    FlashLiteReplayRunner,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const imageOps = yield* ImageOps;
      const faceBlur = yield* FaceBlur;
      const detector = yield* PersonDetector;
      const zones = configuredZones(settings);
      const cropMaxSide = settings.cropMaxSide ?? 512;
      const apiKey = Redacted.value(settings.geminiApiKey);
      const defaultModel = settings.geminiModel ?? DEFAULT_GEMINI_MODEL;
      const thinkingLevel = settings.geminiThinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL;
      const baseUrl =
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com");
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;

      const evaluate = (input: {
        readonly frameJpeg: Uint8Array;
        readonly instruction: string;
        readonly promptVersionId: string;
        readonly modelId?: string;
      }) =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          const model = input.modelId ?? defaultModel;
          const endpoint = generateUrl(baseUrl, model);
          const at = startedAt;
          const crops = yield* Effect.forEach(
            zones,
            ({ zone, shape }) =>
              imageOps.crop({
                jpeg: input.frameJpeg,
                zone,
                shape,
                at,
                maxSide: cropMaxSide,
              }),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.catch((error) =>
              Effect.fail(
                new FlashLiteReplayError({
                  reason: error._tag === "ImageDecodeError" ? "decode_failed" : "crop_failed",
                }),
              ),
            ),
          );
          const boxes = yield* detector
            .detect(input.frameJpeg)
            .pipe(Effect.catchTag("PersonDetectorError", () => Effect.succeed([])));
          const blurred = yield* faceBlur
            .llmCrops({
              frameJpeg: input.frameJpeg,
              crops,
              personBoxes: boxes,
            })
            .pipe(
              Effect.catchTag("FaceBlurError", (error) =>
                Effect.fail(new FlashLiteReplayError({ reason: error.reason })),
              ),
            );
          const body = JSON.stringify(buildBody(input.instruction, blurred, thinkingLevel));
          const response = yield* Effect.tryPromise({
            try: async (signal) => {
              const raw = await fetchImpl(endpoint.href, {
                method: "POST",
                headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
                body,
                signal,
              });
              return { status: raw.status, bodyText: await raw.text() };
            },
            catch: (error) =>
              new FlashLiteReplayError({
                reason: error instanceof Error ? error.message : "fetch_failed",
              }),
          }).pipe(
            Effect.timeout(Duration.seconds(timeoutSeconds)),
            Effect.mapError((error) =>
              Cause.isTimeoutError(error) ? new FlashLiteReplayError({ reason: "timeout" }) : error,
            ),
          );
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(
              new FlashLiteReplayError({ reason: `http_${response.status}` }),
            );
          }
          const parsed = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({
                candidates: Schema.Array(
                  Schema.Struct({
                    content: Schema.Struct({
                      parts: Schema.Array(Schema.Struct({ text: Schema.String })),
                    }),
                  }),
                ),
                usageMetadata: Schema.optional(
                  Schema.Struct({ promptTokenCount: Schema.optional(Schema.Number) }),
                ),
              }),
            ),
          )(response.bodyText).pipe(
            Effect.mapError(() => new FlashLiteReplayError({ reason: "bad_response" })),
          );
          const text = parsed.candidates[0]?.content.parts[0]?.text;
          if (text === undefined) {
            return yield* Effect.fail(new FlashLiteReplayError({ reason: "missing_text" }));
          }
          const zonesJson = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Struct({ zones: Schema.Array(LlmZoneEntrySchema) })),
          )(text).pipe(Effect.mapError(() => new FlashLiteReplayError({ reason: "bad_zones" })));
          const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
          const tokens = parsed.usageMetadata?.promptTokenCount ?? 0;
          return {
            status: "ok",
            latencyMs,
            costUsdEstimate: flashLiteCostEstimate(tokens),
            modelId: model,
            promptVersionId: input.promptVersionId,
            zones: zonesJson.zones.map((zone) => ({
              zone: zone.zone,
              persons: zone.persons,
              confidence: zone.confidence,
            })),
          } as const;
        });

      return { evaluate };
    }),
  );

export const FlashLiteReplayRunnerLive = makeFlashLiteReplayRunner();
