import { randomBytes } from "node:crypto";
import { Effect, Layer, Option, Ref, Redacted } from "effect";
import { SettingsConfig } from "../../config/Config.js";
import {
  FrameSource,
  HttpStatus,
  Network,
  NotAnImage,
  Timeout,
  Unauthorized,
  type Frame,
  type FrameSourceError,
} from "../FrameSource.js";
import {
  buildAuthorization,
  parseWwwAuthenticate,
  randomCnonce,
  type DigestChallenge,
} from "./digest.js";

const jpegMarker = new Uint8Array([0xff, 0xd8]);

const isJpeg = (body: Uint8Array): boolean =>
  body.length >= 2 && body[0] === jpegMarker[0] && body[1] === jpegMarker[1];

type Session = {
  readonly challenge: DigestChallenge;
  readonly nc: number;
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

const snapshotPath = (base: URL, channel: number): URL => {
  const url = new URL(base.href);
  const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${prefix}/cgi-bin/snapshot.cgi`;
  url.search = `channel=${channel}`;
  return url;
};

const requestPath = (url: URL): string => `${url.pathname}${url.search}`;

const mapFetchError = (error: unknown): FrameSourceError => {
  if (error instanceof Error && error.name === "AbortError") {
    return new Timeout({});
  }
  const reason = error instanceof Error ? error.message : "fetch failed";
  return new Network({ reason });
};

const readBody = (response: {
  arrayBuffer(): Promise<ArrayBuffer>;
}): Effect.Effect<Uint8Array, never> =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await response.arrayBuffer()),
    catch: () => new Uint8Array(0),
  }).pipe(Effect.orDie);

const classifyStatus = (status: number, afterAuth: boolean): FrameSourceError => {
  if (status === 401 && afterAuth) {
    return new Unauthorized({});
  }
  return new HttpStatus({ status });
};

export const makeDahuaSnapshotSource = (fetchImpl: FetchLike = (url, init) => fetch(url, init)) =>
  Layer.effect(
    FrameSource,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const sessionRef = yield* Ref.make<Option.Option<Session>>(Option.none());

      const doRequest = (
        authorization: string | undefined,
        timeoutMs: number,
      ): Effect.Effect<
        {
          readonly status: number;
          readonly headers: { get(name: string): string | null };
          readonly body: Uint8Array;
        },
        FrameSourceError
      > =>
        Effect.gen(function* () {
          const url = snapshotPath(settings.dahuaUrl, settings.dahuaChannel ?? 1);
          const headers: Record<string, string> = {};
          if (authorization !== undefined) {
            headers.Authorization = authorization;
          }
          const response = yield* Effect.tryPromise({
            try: () =>
              fetchImpl(url.href, {
                method: "GET",
                headers,
                signal: AbortSignal.timeout(timeoutMs),
              }),
            catch: mapFetchError,
          });
          const body = yield* readBody(response);
          return { status: response.status, headers: response.headers, body };
        });

      const capture = (): Effect.Effect<Frame, FrameSourceError> =>
        Effect.gen(function* () {
          const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const password = Redacted.value(settings.dahuaPassword);
          const url = snapshotPath(settings.dahuaUrl, settings.dahuaChannel ?? 1);
          const uri = requestPath(url);
          const timeoutMs = (settings.snapshotTimeoutSeconds ?? 5) * 1000;

          const session = yield* Ref.get(sessionRef);
          let authorization: string | undefined;
          let activeChallenge: DigestChallenge | undefined;
          let nc = 1;

          if (Option.isSome(session)) {
            activeChallenge = session.value.challenge;
            nc = session.value.nc;
            authorization = buildAuthorization({
              challenge: activeChallenge,
              username: settings.dahuaUser,
              password,
              method: "GET",
              uri,
              nc,
              cnonce: randomCnonce(randomBytes),
            });
          }

          let response = yield* doRequest(authorization, timeoutMs);

          if (response.status === 401) {
            const challengeHeader = response.headers.get("WWW-Authenticate");
            if (challengeHeader === null) {
              return yield* Effect.fail(
                authorization !== undefined
                  ? new Unauthorized({})
                  : new HttpStatus({ status: 401 }),
              );
            }
            const challenge = parseWwwAuthenticate(challengeHeader);
            if (challenge === undefined) {
              return yield* Effect.fail(new HttpStatus({ status: 401 }));
            }
            if (authorization !== undefined) {
              yield* Ref.set(sessionRef, Option.none());
            }
            const digestHeader = buildAuthorization({
              challenge,
              username: settings.dahuaUser,
              password,
              method: "GET",
              uri,
              nc: 1,
              cnonce: randomCnonce(randomBytes),
            });
            response = yield* doRequest(digestHeader, timeoutMs);
            if (response.status === 401) {
              return yield* Effect.fail(new Unauthorized({}));
            }
            activeChallenge = challenge;
            nc = 2;
          }

          if (response.status !== 200) {
            return yield* Effect.fail(classifyStatus(response.status, authorization !== undefined));
          }

          if (!isJpeg(response.body)) {
            return yield* Effect.fail(new NotAnImage({}));
          }

          if (activeChallenge !== undefined) {
            yield* Ref.set(sessionRef, Option.some({ challenge: activeChallenge, nc: nc + 1 }));
          }

          return { jpeg: response.body, at } satisfies Frame;
        });

      return { capture };
    }),
  );

export const DahuaSnapshotSourceLive = makeDahuaSnapshotSource();
