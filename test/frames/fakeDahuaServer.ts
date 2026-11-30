import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  buildAuthorization,
  type DigestChallenge,
  parseWwwAuthenticate,
} from "../../src/frames/dahua/digest.js";

export type FakeDahuaOptions = {
  readonly password: string;
  readonly user: string;
  readonly channel: number;
  readonly jpeg: Uint8Array;
  readonly jpegSequence?: ReadonlyArray<Uint8Array>;
  readonly body?: Uint8Array;
  readonly status?: number;
  readonly hang?: boolean;
  readonly onRequest?: () => void;
  readonly rotateNonceAfterSuccess?: boolean;
  readonly authorizedFailures?: number;
};

export type RecordedRequest = {
  readonly url: string;
  readonly authorization: string | undefined;
};

const parseDigestAuth = (header: string | undefined): { [key: string]: string } | undefined => {
  if (header === undefined || !header.startsWith("Digest ")) {
    return undefined;
  }
  const params: { [key: string]: string } = {};
  for (const part of header.slice("Digest ".length).split(",")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    params[key] = value;
  }
  return params;
};

const authorize = (
  authHeader: string | undefined,
  challenge: DigestChallenge,
  password: string,
  user: string,
  method: string,
  uri: string,
): boolean => {
  const params = parseDigestAuth(authHeader);
  if (params === undefined || params.username !== user || params.cnonce === undefined) {
    return false;
  }
  const expected = buildAuthorization({
    challenge,
    username: user,
    password,
    method,
    uri,
    nc: Number.parseInt(params.nc ?? "0", 16),
    cnonce: params.cnonce,
  });
  return /response="([^"]+)"/.exec(expected)?.[1] === params.response;
};

export type FakeDahua = {
  readonly baseUrl: string;
  readonly requests: Array<RecordedRequest>;
  readonly close: () => Promise<void>;
};

const nonceA = "a7f3d9f1b2e4c5d6e7f8a9b0c1d2e3f4";
const nonceB = "b8e4c0a2c3f5d6e7f8091a2b3c4d5e6f";

const headerFor = (realm: string, nonce: string): string =>
  `Digest realm="${realm}", nonce="${nonce}", qop="auth", algorithm=MD5`;

export const startFakeDahua = (options: FakeDahuaOptions): Promise<FakeDahua> =>
  new Promise((resolve, reject) => {
    const realm = "example-realm";
    const challengeA = parseWwwAuthenticate(headerFor(realm, nonceA));
    const challengeB = parseWwwAuthenticate(headerFor(realm, nonceB));
    if (challengeA === undefined || challengeB === undefined) {
      reject(new Error("invalid challenge"));
      return;
    }
    let nonce = nonceA;
    let failuresLeft = options.authorizedFailures ?? 0;
    let successes = 0;
    const requests: Array<RecordedRequest> = [];

    const challengeNow = (): DigestChallenge => (nonce === nonceA ? challengeA : challengeB);

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const run = async (): Promise<void> => {
        options.onRequest?.();
        requests.push({ url: req.url ?? "", authorization: req.headers.authorization });
        if (options.hang === true) {
          await new Promise<void>((done) => {
            req.on("close", () => done());
          });
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (
          url.pathname !== "/cgi-bin/snapshot.cgi" ||
          url.searchParams.get("channel") !== String(options.channel)
        ) {
          res.writeHead(404);
          res.end();
          return;
        }
        const auth = req.headers.authorization;
        const www = headerFor(realm, nonce);
        if (auth === undefined) {
          res.writeHead(401, { "WWW-Authenticate": www });
          res.end();
          return;
        }
        const uri = `${url.pathname}${url.search}`;
        if (
          !authorize(auth, challengeNow(), options.password, options.user, req.method ?? "GET", uri)
        ) {
          res.writeHead(401, { "WWW-Authenticate": www });
          res.end();
          return;
        }
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          res.writeHead(options.status ?? 500);
          res.end();
          return;
        }
        if (options.status !== undefined && options.authorizedFailures === undefined) {
          res.writeHead(options.status);
          res.end(options.body ?? new Uint8Array());
          return;
        }
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        const frameBody =
          options.body ??
          options.jpegSequence?.[Math.min(successes, options.jpegSequence.length - 1)] ??
          options.jpeg;
        res.end(frameBody);
        successes += 1;
        if (options.rotateNonceAfterSuccess === true && successes === 1) {
          nonce = nonceB;
        }
      };
      run().catch(() => {
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end();
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no address"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.closeAllConnections();
            server.close((err) => (err !== undefined ? closeReject(err) : closeResolve()));
          }),
      });
    });
    server.on("error", reject);
  });
