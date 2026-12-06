import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { SettingsConfig } from "../../src/config/Config.ts";
import { DashboardLoginGuard, DashboardLoginGuardLive } from "../../src/web/settings/loginGuard.ts";
import { baseSettings } from "./dashboardSettingsTestUtil.ts";

const guardLayer = DashboardLoginGuardLive.pipe(
  Layer.provide(
    Layer.succeed(SettingsConfig, { ...baseSettings, dashboardLoginMaxFailuresPerMinute: 3 }),
  ),
);

describe("dashboard login guard", () => {
  it.effect("locks after the configured failures in one minute and unlocks later", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const guard = yield* DashboardLoginGuard;
      for (let i = 0; i < 3; i++) {
        expect(yield* guard.isLocked()).toBe(false);
        yield* guard.recordFailure();
      }
      expect(yield* guard.isLocked()).toBe(true);
      yield* TestClock.adjust("60 seconds");
      expect(yield* guard.isLocked()).toBe(false);
    }).pipe(Effect.provide(guardLayer)),
  );

  it.effect("locks after three failure records at one time", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const guard = yield* DashboardLoginGuard;
      yield* Effect.all([guard.recordFailure(), guard.recordFailure(), guard.recordFailure()], {
        concurrency: "unbounded",
      });
      expect(yield* guard.isLocked()).toBe(true);
    }).pipe(Effect.provide(guardLayer)),
  );

  it.effect("a successful login clears the failures", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const guard = yield* DashboardLoginGuard;
      for (let i = 0; i < 3; i++) {
        yield* guard.recordFailure();
      }
      yield* guard.onSuccess();
      expect(yield* guard.isLocked()).toBe(false);
    }).pipe(Effect.provide(guardLayer)),
  );
});
