import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { serviceInfo } from "../../src/core/version.js";

describe("serviceInfo", () => {
  it.effect("exposes the service name and version", () =>
    Effect.sync(() => {
      expect(serviceInfo.name).toBe("ai-reception");
      expect(serviceInfo.version).toBe("0.0.0");
    }),
  );
});
