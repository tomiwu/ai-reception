import { Clock, Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../../config/Config.ts";
import { emptyRateLimitState, tryTake } from "../../core/rateLimit.ts";

// Counts failed login tries in a sliding one-minute window.
// When the limit is reached, all tries are refused, also with the correct password.
export class DashboardLoginGuard extends Context.Service<
  DashboardLoginGuard,
  {
    readonly isLocked: () => Effect.Effect<boolean>;
    readonly recordFailure: () => Effect.Effect<void>;
    readonly onSuccess: () => Effect.Effect<void>;
  }
>()("DashboardLoginGuard") {}

export const DashboardLoginGuardLive = Layer.effect(
  DashboardLoginGuard,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const maxPerMinute = settings.dashboardLoginMaxFailuresPerMinute ?? 5;
    const stateRef = yield* Ref.make(emptyRateLimitState());

    return {
      isLocked: () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const state = yield* Ref.get(stateRef);
          return !tryTake(state, now, maxPerMinute).allowed;
        }),
      // Ref.update applies each failure in full, so parallel tries are not lost.
      recordFailure: () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* Ref.update(stateRef, (state) => tryTake(state, now, maxPerMinute).state);
        }),
      onSuccess: () => Ref.set(stateRef, emptyRateLimitState()),
    };
  }),
);
