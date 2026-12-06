import { afterEach, describe, expect, it, vi } from "vitest";

const timingSafeEqual = vi.hoisted(() => vi.fn());

vi.mock("node:crypto", async () => {
  const actual = await vi.importActual<typeof import("node:crypto")>("node:crypto");
  return {
    ...actual,
    timingSafeEqual: (
      left: Parameters<typeof actual.timingSafeEqual>[0],
      right: Parameters<typeof actual.timingSafeEqual>[1],
    ) => {
      timingSafeEqual(left, right);
      return actual.timingSafeEqual(left, right);
    },
  };
});

import { passwordsMatch } from "../../src/web/settings/password.ts";

describe("dashboard password compare", () => {
  afterEach(() => {
    timingSafeEqual.mockClear();
  });

  it("accepts a matching password and rejects a wrong one", () => {
    expect(
      passwordsMatch("example-dashboard-admin-password", "example-dashboard-admin-password"),
    ).toBe(true);
    expect(passwordsMatch("wrong", "example-dashboard-admin-password")).toBe(false);
  });

  it("compares sha256 digests with timingSafeEqual", () => {
    expect(passwordsMatch("short", "example-dashboard-admin-password")).toBe(false);
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
    const [left, right] = timingSafeEqual.mock.calls[0] ?? [];
    expect(left).toBeInstanceOf(Buffer);
    expect(right).toBeInstanceOf(Buffer);
    if (left instanceof Buffer && right instanceof Buffer) {
      expect(left.length).toBe(right.length);
    }
  });
});
