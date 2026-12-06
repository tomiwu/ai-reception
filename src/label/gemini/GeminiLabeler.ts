import { Buffer } from "node:buffer";
import { Cause, Clock, Duration, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import { flashLitePromptVersionId } from "../../core/operatorSettings.ts";
import { GEMINI_INSTRUCTION, GEMINI_PROMPT_VERSION_ID } from "../../core/geminiPrompt.ts";
import { LiveOperatorSettings } from "../../config/LiveOperatorSettings.ts";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_THINKING_LEVEL,
  SettingsConfig,
} from "../../config/Config.ts";
import type { Zone } from "../../core/zones.ts";
import type { ZoneCrop } from "../../frames/ImageOps.ts";
import {
  Labeler,
  LabelerBadResponse,
  type LabelerError,
  LabelerHttpError,
  LabelerRateLimited,
  LabelerTimeout,
  type ZoneLabel,
} from "../Labeler.ts";
import { LlmUsage } from "../LlmUsage.ts";

export { GEMINI_INSTRUCTION, GEMINI_PROMPT_VERSION_ID } from "../../core/geminiPrompt.ts";

const LlmZoneEntrySchema = Schema.Struct({
  zone: Schema.Literals(["guest", "staff"] as const),
  persons: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  confidence: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
});

const LlmZonesResponseSchema = Schema.Struct({
  zones: Schema.Array(LlmZoneEntrySchema),
});

const GeminiResponseSchema = Schema.Struct({
  candidates: Schema.Array(
    Schema.Struct({
      content: Schema.Struct({
        parts: Schema.Array(Schema.Struct({ text: Schema.String })),
      }),
    }),
  ),
  usageMetadata: Schema.optional(
    Schema.Struct({
      promptTokenCount: Schema.optional(Schema.Number),
      candidatesTokenCount: Schema.optional(Schema.Number),
    }),
  ),
});

type GeminiResponse = Schema.Schema.Type<typeof GeminiResponseSchema>;
type LlmZone = Schema.Schema.Type<typeof LlmZoneEntrySchema>;

const decodeGeminiResponse = Schema.decodeUnknownEffect(GeminiResponseSchema);
const decodeLlmZones = Schema.decodeUnknownEffect(LlmZonesResponseSchema);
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

type SnapshotResponse = {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly bodyText: string;
};

const orderedZones = (zones: ReadonlyArray<Zone>): ReadonlyArray<Zone> => [...zones].sort();

const sameZones = (left: ReadonlyArray<Zone>, right: ReadonlyArray<Zone>): boolean =>
  left.length === right.length && left.every((zone, index) => zone === right[index]);

const readJson = (text: string, reason: string) =>
  decodeJson(text).pipe(Effect.mapError(() => new LabelerBadResponse({ reason })));

const generateUrl = (base: URL, model: string): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/v1beta/models/${model}:generateContent`;
  url.search = "";
  return url;
};

const responseSchemaForApi = {
  type: "object",
  properties: {
    zones: {
      type: "array",
      items: {
        type: "object",
        properties: {
          zone: { type: "string", enum: ["guest", "staff"] },
          persons: { type: "integer" },
          confidence: { type: "number" },
        },
        required: ["zone", "persons", "confidence"],
      },
    },
  },
  required: ["zones"],
} as const;

const buildRequestBody = (
  crops: ReadonlyArray<ZoneCrop>,
  thinkingLevel: string,
  instruction: string,
): unknown => {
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

const labelsFor = (
  crops: ReadonlyArray<ZoneCrop>,
  zones: ReadonlyArray<LlmZone>,
  model: string,
  at: number,
  promptVersion: string,
): Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerBadResponse> => {
  const cropZones = orderedZones(crops.map((crop) => crop.zone));
  const responseZones = orderedZones(zones.map((entry) => entry.zone));
  if (!sameZones(cropZones, responseZones)) {
    return Effect.fail(new LabelerBadResponse({ reason: "Zone mismatch" }));
  }
  const byZone = new Map(zones.map((entry) => [entry.zone, entry]));
  const labels: Array<ZoneLabel> = [];
  for (const crop of crops) {
    const entry = byZone.get(crop.zone);
    if (entry === undefined) {
      return Effect.fail(new LabelerBadResponse({ reason: "Zone mismatch" }));
    }
    labels.push({
      zone: entry.zone,
      persons: entry.persons,
      confidence: entry.confidence,
      model,
      at,
      promptVersion,
    });
  }
  return Effect.succeed(labels);
};

const parseRetryAfter = (headers: { get(name: string): string | null }): number | undefined => {
  const header = headers.get("retry-after");
  if (header === null) {
    return undefined;
  }
  const seconds = Number.parseInt(header, 10);
  return Number.isFinite(seconds) ? seconds : undefined;
};

const decodeText = (response: GeminiResponse): Effect.Effect<string, LabelerBadResponse> => {
  const candidate = response.candidates[0];
  const text = candidate?.content.parts[0]?.text;
  if (text === undefined || text === "") {
    return Effect.fail(new LabelerBadResponse({ reason: "Missing candidate text" }));
  }
  return Effect.succeed(text);
};

const retrySchedule = Schedule.exponential(Duration.seconds(1)).pipe(Schedule.upTo({ times: 2 }));

const isRetryable = (error: LabelerError): boolean =>
  error._tag === "LabelerTimeout" || (error._tag === "LabelerHttpError" && error.status >= 500);

const mapFetchError = (error: unknown): LabelerHttpError | LabelerTimeout => {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new LabelerTimeout({});
  }
  return new LabelerHttpError({ status: 0 });
};

const discardErrorBody = (text: () => Promise<string>): Promise<void> =>
  text().then(
    () => undefined,
    () => undefined,
  );

export const makeGeminiLabeler = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Labeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const liveOperator = yield* LiveOperatorSettings;
      const usage = yield* LlmUsage;
      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.geminiModel ?? DEFAULT_GEMINI_MODEL;
      const thinkingLevel = settings.geminiThinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL;
      const baseUrl =
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com");
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const endpoint = generateUrl(baseUrl, model);

      const callOnce = (
        crops: ReadonlyArray<ZoneCrop>,
      ): Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError> =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          const operator = yield* liveOperator.snapshot();
          const instruction = operator.flashLitePrompt ?? GEMINI_INSTRUCTION;
          const promptVersion = operator.flashLitePromptVersionId;
          const body = JSON.stringify(buildRequestBody(crops, thinkingLevel, instruction));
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
              if (raw.status < 200 || raw.status >= 300) {
                await discardErrorBody(() => raw.text());
                return { status: raw.status, headers: raw.headers, bodyText: "" };
              }
              return {
                status: raw.status,
                headers: raw.headers,
                bodyText: await raw.text(),
              } satisfies SnapshotResponse;
            },
            catch: (error) => mapFetchError(error),
          }).pipe(
            Effect.timeout(Duration.seconds(timeoutSeconds)),
            Effect.mapError((error) =>
              Cause.isTimeoutError(error) ? new LabelerTimeout({}) : error,
            ),
          );

          if (response.status === 429) {
            const retryAfterSeconds = parseRetryAfter(response.headers);
            return yield* Effect.fail(
              retryAfterSeconds === undefined
                ? new LabelerRateLimited({})
                : new LabelerRateLimited({ retryAfterSeconds }),
            );
          }

          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(new LabelerHttpError({ status: response.status }));
          }

          const geminiJson = yield* readJson(response.bodyText, "Invalid Gemini response JSON");
          const parsed = yield* decodeGeminiResponse(geminiJson).pipe(
            Effect.mapError(
              () => new LabelerBadResponse({ reason: "Invalid Gemini response shape" }),
            ),
          );
          const text = yield* decodeText(parsed);
          const zonesRaw = yield* readJson(text, "Invalid zone JSON text");
          const zonesJson = yield* decodeLlmZones(zonesRaw).pipe(
            Effect.mapError(() => new LabelerBadResponse({ reason: "Invalid zone JSON" })),
          );
          const labels = yield* labelsFor(crops, zonesJson.zones, model, startedAt, promptVersion);
          const finishedAt = yield* Clock.currentTimeMillis;
          const promptTokens = parsed.usageMetadata?.promptTokenCount ?? 0;
          const candidateTokens = parsed.usageMetadata?.candidatesTokenCount ?? 0;
          yield* usage.record({ promptTokens, candidateTokens });
          yield* Effect.logDebug({
            event: "gemini_label",
            model,
            zones: orderedZones(crops.map((crop) => crop.zone)),
            promptTokenCount: promptTokens,
            candidatesTokenCount: candidateTokens,
            durationMs: finishedAt - startedAt,
          });
          return labels;
        });

      const label = (crops: ReadonlyArray<ZoneCrop>) =>
        callOnce(crops).pipe(
          Effect.retry({
            schedule: retrySchedule,
            while: isRetryable,
          }),
        );

      return { label };
    }),
  );

export const GeminiLabelerLive = makeGeminiLabeler();
