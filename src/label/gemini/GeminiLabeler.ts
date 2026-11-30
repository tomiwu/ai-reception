import { Buffer } from "node:buffer";
import { Cause, Duration, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import { SettingsConfig } from "../../config/Config.js";
import type { Zone } from "../../core/zones.js";
import type { ZoneCrop } from "../../frames/ImageOps.js";
import {
  expectedZones,
  Labeler,
  LabelerBadResponse,
  LabelerHttpError,
  LabelerRateLimited,
  LabelerTimeout,
  type LabelerError,
  type ZoneLabel,
} from "../Labeler.js";

export const GEMINI_INSTRUCTION =
  "Count the persons in each zone image. A person behind a counter or at a desk counts for the staff zone. A person in front of the counter counts for the guest zone. Count only real persons, not pictures, reflections or mannequins. Give a confidence from 0 to 1.";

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
type LlmZonesResponse = Schema.Schema.Type<typeof LlmZonesResponseSchema>;

const decodeGeminiResponse = Schema.decodeUnknownEffect(GeminiResponseSchema);
const decodeLlmZones = Schema.decodeUnknownEffect(LlmZonesResponseSchema);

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

const buildRequestBody = (crops: ReadonlyArray<ZoneCrop>): unknown => {
  const parts: Array<Record<string, unknown>> = [{ text: GEMINI_INSTRUCTION }];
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
    },
  };
};

const zoneMismatch = (
  crops: ReadonlyArray<ZoneCrop>,
  zones: LlmZonesResponse["zones"],
): boolean => {
  const expected = expectedZones(crops);
  if (zones.length !== expected.length) {
    return true;
  }
  const received = [...zones.map((entry) => entry.zone)].sort((left, right) =>
    left.localeCompare(right),
  );
  for (let index = 0; index < expected.length; index++) {
    if (expected[index] !== received[index]) {
      return true;
    }
  }
  return false;
};

const toZoneLabels = (
  crops: ReadonlyArray<ZoneCrop>,
  zones: LlmZonesResponse["zones"],
  model: string,
  at: number,
): ReadonlyArray<ZoneLabel> => {
  const byZone = new Map<Zone, LlmZonesResponse["zones"][number]>();
  for (const entry of zones) {
    byZone.set(entry.zone, entry);
  }
  return crops.map((crop) => {
    const entry = byZone.get(crop.zone);
    if (entry === undefined) {
      return { zone: crop.zone, persons: 0, confidence: 0, model, at };
    }
    return {
      zone: entry.zone,
      persons: entry.persons,
      confidence: entry.confidence,
      model,
      at,
    };
  });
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
  const part = candidate?.content.parts[0];
  const text = part?.text;
  if (text === undefined || text === "") {
    return Effect.fail(new LabelerBadResponse({ reason: "Missing candidate text" }));
  }
  return Effect.succeed(text);
};

const retrySchedule = Schedule.exponential(Duration.seconds(1)).pipe(Schedule.upTo({ times: 2 }));

const isRetryable = (error: LabelerError): boolean =>
  error._tag === "LabelerTimeout" || (error._tag === "LabelerHttpError" && error.status >= 500);

export const makeGeminiLabeler = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    Labeler,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const apiKey = Redacted.value(settings.geminiApiKey);
      const model = settings.geminiModel ?? "gemini-flash-lite-latest";
      const baseUrl =
        settings.geminiBaseUrl ?? new URL("https://generativelanguage.googleapis.com");
      const timeoutSeconds = settings.llmTimeoutSeconds ?? 15;
      const endpoint = generateUrl(baseUrl, model);

      const callOnce = (
        crops: ReadonlyArray<ZoneCrop>,
      ): Effect.Effect<ReadonlyArray<ZoneLabel>, LabelerError> =>
        Effect.gen(function* () {
          const startedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const body = JSON.stringify(buildRequestBody(crops));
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
                bodyText: await raw.text(),
              } satisfies SnapshotResponse;
            },
            catch: () => new LabelerHttpError({ status: 0 }),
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

          let geminiJson: unknown;
          try {
            geminiJson = JSON.parse(response.bodyText) as unknown;
          } catch {
            return yield* Effect.fail(
              new LabelerBadResponse({ reason: "Invalid Gemini response JSON" }),
            );
          }

          const parsed = yield* decodeGeminiResponse(geminiJson).pipe(
            Effect.mapError(
              () => new LabelerBadResponse({ reason: "Invalid Gemini response shape" }),
            ),
          );

          const text = yield* decodeText(parsed);
          let zonesRaw: unknown;
          try {
            zonesRaw = JSON.parse(text) as unknown;
          } catch {
            return yield* Effect.fail(new LabelerBadResponse({ reason: "Invalid zone JSON text" }));
          }

          const zonesJson = yield* decodeLlmZones(zonesRaw).pipe(
            Effect.mapError(() => new LabelerBadResponse({ reason: "Invalid zone JSON" })),
          );

          if (zoneMismatch(crops, zonesJson.zones)) {
            return yield* Effect.fail(new LabelerBadResponse({ reason: "Zone mismatch" }));
          }

          const finishedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const promptTokens = parsed.usageMetadata?.promptTokenCount;
          const candidatesTokens = parsed.usageMetadata?.candidatesTokenCount;

          yield* Effect.logDebug({
            event: "gemini_label",
            model,
            zones: expectedZones(crops),
            promptTokenCount: promptTokens,
            candidatesTokenCount: candidatesTokens,
            durationMs: finishedAt - startedAt,
          });

          return toZoneLabels(crops, zonesJson.zones, model, startedAt);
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
