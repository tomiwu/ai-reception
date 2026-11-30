import { describe, expect, it } from "@effect/vitest";
import {
  buildAuthorization,
  parseWwwAuthenticate,
  randomCnonce,
} from "../../src/frames/dahua/digest.js";

const rfc2617Header =
  'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"';

const rfc7616Header =
  'Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=SHA-256, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"';

describe("digest", () => {
  it("parses the RFC 2617 challenge and selects qop=auth", () => {
    expect(parseWwwAuthenticate(rfc2617Header)).toEqual({
      scheme: "Digest",
      realm: "testrealm@host.com",
      nonce: "dcd98b7102dd2f0e8b11d0f600bfb0c093",
      opaque: "5ccc069c403ebaf9f0171e9517f40e41",
      qop: "auth",
      algorithm: "MD5",
    });
  });

  it("builds the RFC 2617 Authorization response", () => {
    const challenge = parseWwwAuthenticate(rfc2617Header);
    expect(challenge).toBeDefined();
    if (challenge === undefined) {
      return;
    }
    const header = buildAuthorization({
      challenge,
      username: "Mufasa",
      password: "Circle Of Life",
      method: "GET",
      uri: "/dir/index.html",
      nc: 1,
      cnonce: "0a4f113b",
    });
    expect(header).toContain('username="Mufasa"');
    expect(header).toContain('realm="testrealm@host.com"');
    expect(header).toContain('nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"');
    expect(header).toContain('uri="/dir/index.html"');
    expect(header).toContain("qop=auth,");
    expect(header).not.toContain("auth-int");
    expect(header).toContain("nc=00000001");
    expect(header).toContain('cnonce="0a4f113b"');
    expect(header).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(header).toContain('opaque="5ccc069c403ebaf9f0171e9517f40e41"');
  });

  it("builds the RFC 7616 SHA-256 Authorization response", () => {
    const challenge = parseWwwAuthenticate(rfc7616Header);
    expect(challenge).toEqual({
      scheme: "Digest",
      realm: "http-auth@example.org",
      nonce: "7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v",
      opaque: "FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS",
      qop: "auth",
      algorithm: "SHA-256",
    });
    if (challenge === undefined) {
      return;
    }
    const header = buildAuthorization({
      challenge,
      username: "Mufasa",
      password: "Circle of Life",
      method: "GET",
      uri: "/dir/index.html",
      nc: 1,
      cnonce: "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ",
    });
    expect(header).toContain("algorithm=SHA-256");
    expect(header).toContain("qop=auth,");
    expect(header).toContain(
      'response="753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1"',
    );
  });

  it("builds a response when the challenge has no qop", () => {
    const challenge = parseWwwAuthenticate(
      'Digest realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"',
    );
    expect(challenge?.qop).toBeUndefined();
    if (challenge === undefined) {
      return;
    }
    const header = buildAuthorization({
      challenge,
      username: "Mufasa",
      password: "Circle Of Life",
      method: "GET",
      uri: "/dir/index.html",
      nc: 1,
      cnonce: "0a4f113b",
    });
    expect(header).not.toContain("qop=");
    expect(header).not.toContain("nc=");
    expect(header).toContain('response="670fd8c2df070c60b045671b8b24ff02"');
  });

  it("returns undefined for a non-Digest header", () => {
    expect(parseWwwAuthenticate('Basic realm="test"')).toBeUndefined();
  });

  it("builds cnonce from the injected random bytes", () => {
    const bytes = new Uint8Array([0x0a, 0x4f, 0x11, 0x3b, 0x00, 0x00, 0x00, 0x00]);
    expect(randomCnonce(() => bytes)).toBe("0a4f113b00000000");
  });
});
