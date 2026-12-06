import { describe, expect, it } from "@effect/vitest";
import { passwordsMatch } from "../../src/web/settings/password.ts";

describe("dashboard password compare", () => {
  it("accepts a matching password and rejects a wrong one", () => {
    expect(
      passwordsMatch("example-dashboard-admin-password", "example-dashboard-admin-password"),
    ).toBe(true);
    expect(passwordsMatch("wrong", "example-dashboard-admin-password")).toBe(false);
  });
});
