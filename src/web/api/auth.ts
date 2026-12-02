import { timingSafeEqual } from "node:crypto";
import { Effect, Redacted } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { SettingsConfig } from "../../config/Config.ts";

const bearerPrefix = "Bearer ";

const safeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
};

export const clientApiEnabled: Effect.Effect<boolean, never, SettingsConfig> = Effect.map(
  SettingsConfig,
  (settings) => settings.clientToken !== undefined,
);

export const guardClientApi: Effect.Effect<
  HttpServerResponse.HttpServerResponse | undefined,
  never,
  SettingsConfig | HttpServerRequest.HttpServerRequest
> = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  if (settings.clientToken === undefined) {
    return HttpServerResponse.empty({ status: 404 });
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const header = request.headers.authorization ?? request.headers.Authorization;
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined || !raw.startsWith(bearerPrefix)) {
    return HttpServerResponse.empty({ status: 401 });
  }
  const token = raw.slice(bearerPrefix.length).trim();
  const expected = Redacted.value(settings.clientToken);
  if (token.length === 0 || !safeEqual(token, expected)) {
    return HttpServerResponse.empty({ status: 401 });
  }
  return undefined;
});

export const withClientApiAuth = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | SettingsConfig | HttpServerRequest.HttpServerRequest
> =>
  Effect.gen(function* () {
    const denied = yield* guardClientApi;
    if (denied !== undefined) {
      return denied;
    }
    return yield* handler;
  });
