import { createHash } from "node:crypto";

export type DigestChallenge = {
  readonly scheme: "Digest";
  readonly realm: string;
  readonly nonce: string;
  readonly opaque: string | undefined;
  readonly qop: string | undefined;
  readonly algorithm: "MD5" | "SHA-256";
};

export type DigestParams = {
  readonly challenge: DigestChallenge;
  readonly username: string;
  readonly password: string;
  readonly method: string;
  readonly uri: string;
  readonly nc: number;
  readonly cnonce: string;
};

const quotedValue = /(\w+)="([^"]*)"/g;

const normalizeAlgorithm = (value: string | undefined): "MD5" | "SHA-256" => {
  if (value === undefined) {
    return "MD5";
  }
  const upper = value.toUpperCase();
  if (upper === "SHA-256" || upper === "SHA256") {
    return "SHA-256";
  }
  return "MD5";
};

const digestHash = (algorithm: DigestChallenge["algorithm"], input: string): string => {
  if (algorithm === "SHA-256") {
    return createHash("sha256").update(input).digest("hex");
  }
  return createHash("md5").update(input).digest("hex");
};

export const parseWwwAuthenticate = (header: string): DigestChallenge | undefined => {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("digest")) {
    return undefined;
  }
  const params: Record<string, string> = {};
  const body = trimmed.slice(trimmed.indexOf(" ") + 1);
  for (const match of body.matchAll(quotedValue)) {
    const key = match[1];
    const value = match[2];
    if (key !== undefined && value !== undefined) {
      params[key] = value;
    }
  }
  const bareQop = /(?:^|,)\s*qop=([^,\s]+)/i.exec(body);
  if (bareQop?.[1] !== undefined && params.qop === undefined) {
    params.qop = bareQop[1].replaceAll('"', "");
  }
  const bareAlgorithm = /(?:^|,)\s*algorithm=([^,\s]+)/i.exec(body);
  if (bareAlgorithm?.[1] !== undefined && params.algorithm === undefined) {
    params.algorithm = bareAlgorithm[1].replaceAll('"', "");
  }
  const realm = params.realm;
  const nonce = params.nonce;
  if (realm === undefined || nonce === undefined) {
    return undefined;
  }
  return {
    scheme: "Digest",
    realm,
    nonce,
    opaque: params.opaque,
    qop: params.qop,
    algorithm: normalizeAlgorithm(params.algorithm),
  };
};

const ha1 = (params: DigestParams): string => {
  const { challenge, username, password } = params;
  return digestHash(challenge.algorithm, `${username}:${challenge.realm}:${password}`);
};

const ha2 = (params: DigestParams): string => {
  const { challenge, method, uri } = params;
  return digestHash(challenge.algorithm, `${method}:${uri}`);
};

const responseDigest = (params: DigestParams): string => {
  const { challenge, nc, cnonce } = params;
  const ncHex = nc.toString(16).padStart(8, "0");
  if (challenge.qop === "auth" || challenge.qop === "auth-int") {
    return digestHash(
      challenge.algorithm,
      `${ha1(params)}:${challenge.nonce}:${ncHex}:${cnonce}:${challenge.qop}:${ha2(params)}`,
    );
  }
  return digestHash(challenge.algorithm, `${ha1(params)}:${challenge.nonce}:${ha2(params)}`);
};

export const buildAuthorization = (params: DigestParams): string => {
  const { challenge, username, uri, nc, cnonce } = params;
  const ncHex = nc.toString(16).padStart(8, "0");
  const parts = [
    `Digest username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `response="${responseDigest(params)}"`,
  ];
  if (challenge.opaque !== undefined) {
    parts.push(`opaque="${challenge.opaque}"`);
  }
  if (challenge.qop !== undefined) {
    parts.push(`qop=${challenge.qop}`, `nc=${ncHex}`, `cnonce="${cnonce}"`);
  }
  if (challenge.algorithm !== "MD5") {
    parts.push(`algorithm=${challenge.algorithm}`);
  }
  return parts.join(", ");
};

export const randomCnonce = (randomBytes: (length: number) => Uint8Array): string =>
  Buffer.from(randomBytes(8)).toString("hex");
