import { Context, Data, Effect, Layer, Ref } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { trimLlmCallTimes } from "../core/personFilter.ts";
import { emptyRateLimitState, type RateLimitState, tryTake } from "../core/rateLimit.ts";

export class ReplayQuotaError extends Data.TaggedError("ReplayQuotaError")<{
  readonly reason: "daily_quota" | "rate_limited" | "live_busy";
}> {}

type KindState = {
  readonly rateLimit: RateLimitState;
  readonly callTimes: ReadonlyArray<number>;
};

type BudgetState = {
  readonly flashLite: KindState;
  readonly decision1: KindState;
  readonly liveInFlight: number;
};

const emptyKind = (): KindState => ({ rateLimit: emptyRateLimitState(), callTimes: [] });

const emptyState = (): BudgetState => ({
  flashLite: emptyKind(),
  decision1: emptyKind(),
  liveInFlight: 0,
});

export class LlmReplayBudget extends Context.Service<
  LlmReplayBudget,
  {
    readonly withLiveSlot: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly tryReplayCall: (
      kind: LlmReplayBudgetKind,
      now: number,
    ) => Effect.Effect<void, ReplayQuotaError>;
    readonly snapshot: () => Effect.Effect<BudgetState>;
  }
>()("LlmReplayBudget") {}

export type LlmReplayBudgetKind = "flash_lite" | "decision1";

const limitsFor = (
  kind: LlmReplayBudgetKind,
  settings: {
    readonly llmMaxCallsPerMinute?: number;
    readonly llmMaxCallsPerDay?: number;
    readonly decision1MaxCallsPerMinute?: number;
    readonly decision1MaxCallsPerDay?: number;
  },
): { readonly perMinute: number; readonly perDay: number } =>
  kind === "flash_lite"
    ? {
        perMinute: settings.llmMaxCallsPerMinute ?? 12,
        perDay: settings.llmMaxCallsPerDay ?? 500,
      }
    : {
        perMinute: settings.decision1MaxCallsPerMinute ?? 30,
        perDay: settings.decision1MaxCallsPerDay ?? 10_000,
      };

export const makeLlmReplayBudget = () =>
  Layer.effect(
    LlmReplayBudget,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const stateRef = yield* Ref.make(emptyState());

      const tryReplayCall = (kind: LlmReplayBudgetKind, now: number) =>
        Ref.modify(stateRef, (state): readonly [ReplayQuotaError | undefined, BudgetState] => {
          if (state.liveInFlight > 0) {
            return [new ReplayQuotaError({ reason: "live_busy" }), state];
          }
          const limits = limitsFor(kind, {
            ...(settings.llmMaxCallsPerMinute === undefined
              ? {}
              : { llmMaxCallsPerMinute: settings.llmMaxCallsPerMinute }),
            ...(settings.llmMaxCallsPerDay === undefined
              ? {}
              : { llmMaxCallsPerDay: settings.llmMaxCallsPerDay }),
            ...(settings.decision1MaxCallsPerMinute === undefined
              ? {}
              : { decision1MaxCallsPerMinute: settings.decision1MaxCallsPerMinute }),
            ...(settings.decision1MaxCallsPerDay === undefined
              ? {}
              : { decision1MaxCallsPerDay: settings.decision1MaxCallsPerDay }),
          });
          const kindState = state[kind === "flash_lite" ? "flashLite" : "decision1"];
          const callTimes = trimLlmCallTimes(kindState.callTimes, now);
          if (callTimes.length >= limits.perDay) {
            return [new ReplayQuotaError({ reason: "daily_quota" }), state];
          }
          const take = tryTake(kindState.rateLimit, now, limits.perMinute);
          if (!take.allowed) {
            return [new ReplayQuotaError({ reason: "rate_limited" }), state];
          }
          const nextKind: KindState = {
            rateLimit: take.state,
            callTimes: [...callTimes, now],
          };
          return [
            undefined,
            {
              ...state,
              ...(kind === "flash_lite" ? { flashLite: nextKind } : { decision1: nextKind }),
            },
          ];
        }).pipe(
          Effect.flatMap((error) => (error === undefined ? Effect.void : Effect.fail(error))),
        );

      const withLiveSlot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Ref.updateAndGet(stateRef, (state) => ({
            ...state,
            liveInFlight: state.liveInFlight + 1,
          })),
          () => effect,
          () =>
            Ref.update(stateRef, (state) => ({
              ...state,
              liveInFlight: Math.max(0, state.liveInFlight - 1),
            })),
        );

      return { tryReplayCall, withLiveSlot, snapshot: () => Ref.get(stateRef) };
    }),
  );

export const LlmReplayBudgetLive = makeLlmReplayBudget();

export const LlmReplayBudgetTest = (
  options: {
    readonly initial?: Partial<BudgetState>;
    readonly reject?: ReplayQuotaError["reason"];
  } = {},
) =>
  Layer.succeed(LlmReplayBudget, {
    tryReplayCall: () =>
      options.reject === undefined
        ? Effect.void
        : Effect.fail(new ReplayQuotaError({ reason: options.reject })),
    withLiveSlot: (effect) => effect,
    snapshot: () => Effect.succeed({ ...emptyState(), ...options.initial }),
  });
