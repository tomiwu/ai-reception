import { Clock, Context, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../../config/Config.ts";
import { emptyRateLimitState, tryTake } from "../../core/rateLimit.ts";

export class DashboardLoginGuard extends Context.Service<
  DashboardLoginGuard,
  {
    readonly recordFailure: () => Effect.Effect<boolean>;
    readonly onSuccess: () => Effect.Effect<void>;
  }
>()("DashboardLoginGuard") {}

export const DashboardLoginGuardLive = Layer.effect(
  DashboardLoginGuard,
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const maxPerMinute = settings.dashboardLoginMaxFailuresPerMinute ?? 5;
    const stateRef = yield* Ref.make(emptyRateLimitState());

    const recordFailure = () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const take = tryTake(yield* Ref.get(stateRef), now, maxPerMinute);
        yield* Ref.set(stateRef, take.state);
        return take.allowed;
      });

    const onSuccess = () => Ref.set(stateRef, emptyRateLimitState());

    return { recordFailure, onSuccess };
  }),
);
