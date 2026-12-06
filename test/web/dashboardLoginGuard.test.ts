import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { SettingsConfig, type Settings } from "../../src/config/Config.ts";
import { DashboardLoginGuard, DashboardLoginGuardLive } from "../../src/web/settings/loginGuard.ts";
import { baseSettings } from "./dashboardSettingsTestUtil.ts";

const settings: Settings = {
  ...baseSettings,
  dashboardAdminPassword: Redacted.make("example-dashboard-admin-password"),
  dashboardLoginMaxFailuresPerMinute: 3,
};

const guardLayer = DashboardLoginGuardLive.pipe(
  Layer.provide(Layer.succeed(SettingsConfig, settings)),
);

describe("dashboard login guard", () => {
  it.effect("rate-limits after repeated failed login tries in one minute", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const guard = yield* DashboardLoginGuard;
      expect(yield* guard.recordFailure()).toBe(true);
      expect(yield* guard.recordFailure()).toBe(true);
      expect(yield* guard.recordFailure()).toBe(true);
      expect(yield* guard.recordFailure()).toBe(false);
      yield* guard.onSuccess();
      expect(yield* guard.recordFailure()).toBe(true);
    }).pipe(Effect.provide(guardLayer)),
  );
});
