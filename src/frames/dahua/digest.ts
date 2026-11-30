import { createHash } from "node:crypto";
import { Option, Schema } from "effect";

export type DigestChallenge = {
  readonly scheme: "Digest";
  readonly realm: string;
  readonly nonce: string;
  readonly opaque: string | undefined;
  readonly qop: "auth" | undefined;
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

const challengeFields = Schema.Struct({
  realm: Schema.NonEmptyString,
  nonce: Schema.NonEmptyString,
  opaque: Schema.optionalKey(Schema.String),
  qop: Schema.optionalKey(Schema.String),
  algorithm: Schema.optionalKey(Schema.String),
});

const decodeChallengeFields = Schema.decodeUnknownOption(challengeFields);

const paramPattern = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g;

const knownKeys = ["realm", "nonce", "opaque", "qop", "algorithm"] as const;

const chooseQop = (value: string | undefined): DigestChallenge["qop"] => {
  if (value === undefined) {
    return undefined;
  }
  const offersAuth = value.split(",").some((part) => part.trim().toLowerCase() === "auth");
  return offersAuth ? "auth" : undefined;
};

const normalizeAlgorithm = (value: string | undefined): DigestChallenge["algorithm"] =>
  value !== undefined && value.toUpperCase().replaceAll("-", "") === "SHA256" ? "SHA-256" : "MD5";

const hash = (algorithm: DigestChallenge["algorithm"], input: string): string =>
  createHash(algorithm === "SHA-256" ? "sha256" : "md5")
    .update(input)
    .digest("hex");

const ncHex = (nc: number): string => nc.toString(16).padStart(8, "0");

export const parseWwwAuthenticate = (header: string): DigestChallenge | undefined => {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("digest")) {
    return undefined;
  }
  const params: { [key: string]: string } = {};
  for (const match of trimmed.matchAll(paramPattern)) {
    const key = match[1]?.toLowerCase();
    const value = match[2] ?? match[3];
    if (key !== undefined && value !== undefined) {
      params[key] = value;
    }
  }
  const picked: { [key: string]: string } = {};
  for (const key of knownKeys) {
    const value = params[key];
    if (value !== undefined) {
      picked[key] = value;
    }
  }
  const decoded = decodeChallengeFields(picked);
  if (Option.isNone(decoded)) {
    return undefined;
  }
  return {
    scheme: "Digest",
    realm: decoded.value.realm,
    nonce: decoded.value.nonce,
    opaque: decoded.value.opaque,
    qop: chooseQop(decoded.value.qop),
    algorithm: normalizeAlgorithm(decoded.value.algorithm),
  };
};

export const buildAuthorization = (params: DigestParams): string => {
  const { challenge, username, password, method, uri, nc, cnonce } = params;
  const count = ncHex(nc);
  const ha1 = hash(challenge.algorithm, `${username}:${challenge.realm}:${password}`);
  const ha2 = hash(challenge.algorithm, `${method}:${uri}`);
  const response =
    challenge.qop === undefined
      ? hash(challenge.algorithm, `${ha1}:${challenge.nonce}:${ha2}`)
      : hash(
          challenge.algorithm,
          `${ha1}:${challenge.nonce}:${count}:${cnonce}:${challenge.qop}:${ha2}`,
        );
  const parts = [
    `Digest username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
  ];
  if (challenge.algorithm !== "MD5") {
    parts.push(`algorithm=${challenge.algorithm}`);
  }
  if (challenge.qop !== undefined) {
    parts.push(`qop=${challenge.qop}`, `nc=${count}`, `cnonce="${cnonce}"`);
  }
  parts.push(`response="${response}"`);
  if (challenge.opaque !== undefined) {
    parts.push(`opaque="${challenge.opaque}"`);
  }
  return parts.join(", ");
};

export const randomCnonce = (randomBytes: (length: number) => Uint8Array): string =>
  Buffer.from(randomBytes(8)).toString("hex");
