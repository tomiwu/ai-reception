import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  parseWwwAuthenticate,
  buildAuthorization,
  type DigestChallenge,
} from "../../src/frames/dahua/digest.js";

export type FakeDahuaOptions = {
  readonly password: string;
  readonly user: string;
  readonly channel: number;
  readonly jpeg: Uint8Array;
  readonly body?: Uint8Array;
  readonly status?: number;
  readonly delayMs?: number;
  readonly realm?: string;
};

const parseDigestAuth = (header: string | undefined): Record<string, string> | undefined => {
  if (header === undefined || !header.startsWith("Digest ")) {
    return undefined;
  }
  const params: Record<string, string> = {};
  const body = header.slice("Digest ".length);
  for (const part of body.split(",")) {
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
  if (params === undefined) {
    return false;
  }
  if (params.username !== user) {
    return false;
  }
  const nc = Number.parseInt(params.nc ?? "0", 16);
  const cnonce = params.cnonce;
  if (cnonce === undefined) {
    return false;
  }
  const expected = buildAuthorization({
    challenge,
    username: user,
    password,
    method,
    uri,
    nc,
    cnonce,
  });
  const expectedResponse = /response="([^"]+)"/.exec(expected)?.[1];
  return expectedResponse === params.response;
};

export type FakeDahua = {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
};

export const startFakeDahua = (options: FakeDahuaOptions): Promise<FakeDahua> =>
  new Promise((resolve, reject) => {
    const realm = options.realm ?? "example-realm";
    const nonce = "a7f3d9f1b2e4c5d6e7f8a9b0c1d2e3f4";
    const challengeHeader = `Digest realm="${realm}", nonce="${nonce}", qop="auth"`;
    const parsedChallenge = parseWwwAuthenticate(challengeHeader);
    if (parsedChallenge === undefined) {
      reject(new Error("invalid challenge"));
      return;
    }
    const challenge: DigestChallenge = parsedChallenge;

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const run = async (): Promise<void> => {
        if (options.delayMs !== undefined && options.delayMs > 0) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/cgi-bin/snapshot.cgi") {
          res.writeHead(404);
          res.end();
          return;
        }
        const channel = url.searchParams.get("channel");
        if (channel !== String(options.channel)) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (options.status !== undefined && req.headers.authorization !== undefined) {
          res.writeHead(options.status);
          res.end(options.body ?? new Uint8Array());
          return;
        }
        const auth = req.headers.authorization;
        if (auth === undefined) {
          res.writeHead(401, { "WWW-Authenticate": challengeHeader });
          res.end();
          return;
        }
        const uri = `${url.pathname}${url.search}`;
        if (!authorize(auth, challenge, options.password, options.user, req.method ?? "GET", uri)) {
          res.writeHead(401, { "WWW-Authenticate": challengeHeader });
          res.end();
          return;
        }
        const payload = options.body ?? options.jpeg;
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(payload);
      };
      run().catch(() => {
        res.writeHead(500);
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
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((err) => (err !== undefined ? closeReject(err) : closeResolve()));
          }),
      });
    });
    server.on("error", reject);
  });
