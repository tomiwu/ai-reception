import { describe, expect, it } from "@effect/vitest";
import { buildAuthorization, parseWwwAuthenticate } from "../../src/frames/dahua/digest.js";

const rfc2617 = {
  header:
    'Digest realm="email@example.com", nonce="dcd98b7102dd2f0e8b11d0e6009150c841", opaque="5ccc069c403ebaf9f61e4095f83883e1", qop="auth"',
  username: "Mufasa",
  password: "Circle Of Life",
  method: "GET",
  uri: "/dir/index.html",
  nc: 1,
  cnonce: "0a4f113b",
  expectedResponse: "afb0fef40a4af1183cdc70c0831d2e8e",
} as const;

describe("digest", () => {
  it("parses a Digest challenge", () => {
    const challenge = parseWwwAuthenticate(rfc2617.header);
    expect(challenge).toEqual({
      scheme: "Digest",
      realm: "email@example.com",
      nonce: "dcd98b7102dd2f0e8b11d0e6009150c841",
      opaque: "5ccc069c403ebaf9f61e4095f83883e1",
      qop: "auth",
      algorithm: "MD5",
    });
  });

  it("builds the RFC 2617 Authorization response", () => {
    const challenge = parseWwwAuthenticate(rfc2617.header);
    if (challenge === undefined) {
      throw new Error("expected challenge");
    }
    const header = buildAuthorization({
      challenge,
      username: rfc2617.username,
      password: rfc2617.password,
      method: rfc2617.method,
      uri: rfc2617.uri,
      nc: rfc2617.nc,
      cnonce: rfc2617.cnonce,
    });
    expect(header).toContain(`response="${rfc2617.expectedResponse}"`);
    expect(header).toContain('username="Mufasa"');
    expect(header).toContain("nc=00000001");
    expect(header).toContain('cnonce="0a4f113b"');
    const responseMatch = /response="([^"]+)"/.exec(header);
    expect(responseMatch?.[1]).toBe(rfc2617.expectedResponse);
  });
});
