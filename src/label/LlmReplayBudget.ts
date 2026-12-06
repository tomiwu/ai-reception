import { Context, Data, Effect, Layer, Ref } from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import { trimLlmCallTimes } from "../core/personFilter.ts";
import { type RateLimitState, tryTake } from "../core/rateLimit.ts";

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

const emptyKind = (): KindState => ({ rateLimit: { calls: [] }, callTimes: [] });

const emptyState = (): BudgetState => ({
  flashLite: emptyKind(),
  decision1: emptyKind(),
  liveInFlight: 0,
});

export class LlmReplayBudget extends Context.Service<
  LlmReplayBudget,
  {
    readonly withLiveSlot: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly tryLiveCall: (
      kind: LlmReplayBudgetKind,
      now: number,
    ) => Effect.Effect<void, ReplayQuotaError>;
    readonly releaseLiveCall: (kind: LlmReplayBudgetKind, now: number) => Effect.Effect<void>;
    readonly tryReplayCall: (
      kind: LlmReplayBudgetKind,
      now: number,
    ) => Effect.Effect<void, ReplayQuotaError>;
    readonly callTimes: (kind: LlmReplayBudgetKind) => Effect.Effect<ReadonlyArray<number>>;
  }
>()("LlmReplayBudget") {}

export type LlmReplayBudgetKind = "flash_lite" | "decision1";

const limitsFor = (
  kind: LlmReplayBudgetKind,
  settings: Settings,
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

const kindState = (state: BudgetState, kind: LlmReplayBudgetKind): KindState =>
  kind === "flash_lite" ? state.flashLite : state.decision1;

const withKind = (state: BudgetState, kind: LlmReplayBudgetKind, next: KindState): BudgetState =>
  kind === "flash_lite" ? { ...state, flashLite: next } : { ...state, decision1: next };

const removeOne = (values: ReadonlyArray<number>, at: number): ReadonlyArray<number> => {
  const index = values.lastIndexOf(at);
  return index < 0 ? values : values.filter((_, item) => item !== index);
};

export const makeLlmReplayBudget = () =>
  Layer.effect(
    LlmReplayBudget,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const stateRef = yield* Ref.make(emptyState());

      const takeSlot = (kind: LlmReplayBudgetKind, now: number, replay: boolean) =>
        Ref.modify(stateRef, (state): readonly [ReplayQuotaError | undefined, BudgetState] => {
          if (replay && state.liveInFlight > 0) {
            return [new ReplayQuotaError({ reason: "live_busy" }), state];
          }
          const cap = limitsFor(kind, settings);
          const current = kindState(state, kind);
          const callTimes = trimLlmCallTimes(current.callTimes, now);
          // Flash-Lite alert candidates may pass the day cap. Replay and Decision 1 stop at it.
          if ((replay || kind === "decision1") && callTimes.length >= cap.perDay) {
            return [new ReplayQuotaError({ reason: "daily_quota" }), state];
          }
          const take = tryTake(current.rateLimit, now, cap.perMinute);
          if (!take.allowed) {
            return [new ReplayQuotaError({ reason: "rate_limited" }), state];
          }
          return [
            undefined,
            withKind(state, kind, { rateLimit: take.state, callTimes: [...callTimes, now] }),
          ];
        }).pipe(
          Effect.flatMap((error) => (error === undefined ? Effect.void : Effect.fail(error))),
        );

      const releaseLiveCall = (kind: LlmReplayBudgetKind, now: number) =>
        Ref.update(stateRef, (state) => {
          const current = kindState(state, kind);
          return withKind(state, kind, {
            rateLimit: { calls: removeOne(current.rateLimit.calls, now) },
            callTimes: removeOne(current.callTimes, now),
          });
        });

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

      return {
        tryLiveCall: (kind, now) => takeSlot(kind, now, false),
        releaseLiveCall,
        tryReplayCall: (kind, now) => takeSlot(kind, now, true),
        withLiveSlot,
        callTimes: (kind) =>
          Ref.get(stateRef).pipe(Effect.map((state) => kindState(state, kind).callTimes)),
      };
    }),
  );

export const LlmReplayBudgetLive = makeLlmReplayBudget();

export const LlmReplayBudgetTest = (
  options: { readonly reject?: ReplayQuotaError["reason"] } = {},
) =>
  Layer.succeed(LlmReplayBudget, {
    tryLiveCall: () => Effect.void,
    releaseLiveCall: () => Effect.void,
    tryReplayCall: () =>
      options.reject === undefined
        ? Effect.void
        : Effect.fail(new ReplayQuotaError({ reason: options.reject })),
    withLiveSlot: (effect) => effect,
    callTimes: () => Effect.succeed([]),
  });
