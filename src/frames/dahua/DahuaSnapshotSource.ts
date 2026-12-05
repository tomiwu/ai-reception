import { randomBytes } from "node:crypto";
import { Cause, Duration, Effect, Layer, Option, Redacted, Ref } from "effect";
import { SettingsConfig } from "../../config/Config.ts";
import {
  type Frame,
  FrameSource,
  type FrameSourceError,
  HttpStatus,
  Network,
  NotAnImage,
  Timeout,
  Unauthorized,
} from "../FrameSource.ts";
import {
  buildAuthorization,
  type DigestChallenge,
  parseWwwAuthenticate,
  randomCnonce,
} from "./digest.ts";

const jpegMarker = new Uint8Array([0xff, 0xd8]);

const isJpeg = (body: Uint8Array): boolean =>
  body.length >= 2 && body[0] === jpegMarker[0] && body[1] === jpegMarker[1];

type Session = {
  readonly challenge: DigestChallenge;
  readonly nc: number;
};

type SnapshotResponse = {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: Uint8Array;
};

type FetchLike = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

const snapshotUrl = (base: URL, channel: number): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/cgi-bin/snapshot.cgi`;
  url.search = `channel=${channel}`;
  return url;
};

const mapFetchError = (error: unknown, password: string): FrameSourceError => {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new Timeout({});
  }
  const raw = error instanceof Error && error.message !== "" ? error.message : "fetch failed";
  return new Network({ reason: raw.replaceAll(password, "[redacted]") });
};

const toFrame = (
  response: SnapshotResponse,
  at: number,
): Effect.Effect<Frame, HttpStatus | NotAnImage> => {
  if (response.status !== 200) {
    return Effect.fail(new HttpStatus({ status: response.status }));
  }
  if (!isJpeg(response.body)) {
    return Effect.fail(new NotAnImage({}));
  }
  return Effect.succeed({ jpeg: response.body, at });
};

const challengeFrom = (
  response: SnapshotResponse,
  sentAuth: boolean,
): Effect.Effect<DigestChallenge, Unauthorized | HttpStatus> => {
  const header = response.headers.get("WWW-Authenticate");
  const challenge = header === null ? undefined : parseWwwAuthenticate(header);
  if (challenge !== undefined) {
    return Effect.succeed(challenge);
  }
  if (sentAuth && header === null) {
    return Effect.fail(new Unauthorized({}));
  }
  return Effect.fail(new HttpStatus({ status: 401 }));
};

export const makeDahuaSnapshotSource = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    FrameSource,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const sessionRef = yield* Ref.make<Option.Option<Session>>(Option.none());
      const password = Redacted.value(settings.dahuaPassword);
      const url = snapshotUrl(settings.dahuaUrl, settings.dahuaChannel ?? 1);
      const uri = `${url.pathname}${url.search}`;

      const request = (authorization?: string): Effect.Effect<SnapshotResponse, FrameSourceError> =>
        Effect.tryPromise({
          try: async (signal) => {
            const response = await fetchImpl(url.href, {
              method: "GET",
              signal,
              headers: authorization === undefined ? {} : { Authorization: authorization },
            });
            return {
              status: response.status,
              headers: response.headers,
              body: new Uint8Array(await response.arrayBuffer()),
            };
          },
          catch: (error) => mapFetchError(error, password),
        }).pipe(
          Effect.timeout(Duration.seconds(settings.snapshotTimeoutSeconds ?? 10)),
          Effect.mapError(
            (error): FrameSourceError => (Cause.isTimeoutError(error) ? new Timeout({}) : error),
          ),
        );

      const authorizationFor = (challenge: DigestChallenge, nc: number): string =>
        buildAuthorization({
          challenge,
          username: settings.dahuaUser,
          password,
          method: "GET",
          uri,
          nc,
          cnonce: randomCnonce(randomBytes),
        });

      const frameAt = Effect.clockWith((clock) => clock.currentTimeMillis);

      const capture = (): Effect.Effect<Frame, FrameSourceError> =>
        Effect.gen(function* () {
          const cached = yield* Ref.get(sessionRef);
          let challengeResponse: SnapshotResponse;
          let sentAuth = false;

          if (Option.isSome(cached)) {
            const session = cached.value;
            const response = yield* request(authorizationFor(session.challenge, session.nc));
            if (response.status !== 401) {
              yield* Ref.set(
                sessionRef,
                Option.some({ challenge: session.challenge, nc: session.nc + 1 }),
              );
              const at = yield* frameAt;
              return yield* toFrame(response, at);
            }
            yield* Ref.set(sessionRef, Option.none());
            challengeResponse = response;
            sentAuth = true;
          } else {
            challengeResponse = yield* request();
            if (challengeResponse.status !== 401) {
              const at = yield* frameAt;
              return yield* toFrame(challengeResponse, at);
            }
          }

          const challenge = yield* challengeFrom(challengeResponse, sentAuth);
          const retried = yield* request(authorizationFor(challenge, 1));
          if (retried.status === 401) {
            return yield* Effect.fail(new Unauthorized({}));
          }
          yield* Ref.set(sessionRef, Option.some({ challenge, nc: 2 }));
          const at = yield* frameAt;
          return yield* toFrame(retried, at);
        });

      return { capture };
    }),
  );

export const DahuaSnapshotSourceLive = makeDahuaSnapshotSource();
