import { createHash, timingSafeEqual } from "node:crypto";
import { Effect, Redacted } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { SettingsConfig } from "../../config/Config.ts";

// Hash both sides so that the compare time does not depend on the token length.
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

// 404 when the client API is off. 401 when the bearer token is missing or wrong.
export const withClientApiAuth = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | SettingsConfig | HttpServerRequest.HttpServerRequest
> =>
  Effect.gen(function* () {
    const { clientToken } = yield* SettingsConfig;
    if (clientToken === undefined) {
      return HttpServerResponse.empty({ status: 404 });
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    const header = request.headers.authorization ?? "";
    if (!timingSafeEqual(digest(header), digest(`Bearer ${Redacted.value(clientToken)}`))) {
      return HttpServerResponse.empty({ status: 401 });
    }
    return yield* handler;
  });
