import { Context, Effect, Layer, Ref } from "effect";

export type LlmUsageSnapshot = {
  readonly calls: number;
  readonly promptTokens: number;
  readonly candidateTokens: number;
};

export interface LlmUsageService {
  readonly record: (usage: {
    readonly promptTokens: number;
    readonly candidateTokens: number;
  }) => Effect.Effect<void>;
  // Gives the totals since the start. A drain does not set them to zero.
  readonly totals: () => Effect.Effect<LlmUsageSnapshot>;
  // Gives the totals since the last drain and sets them to zero.
  readonly drain: () => Effect.Effect<LlmUsageSnapshot>;
}

export class LlmUsage extends Context.Service<LlmUsage, LlmUsageService>()("LlmUsage") {}

const zero: LlmUsageSnapshot = { calls: 0, promptTokens: 0, candidateTokens: 0 };

const add = (
  current: LlmUsageSnapshot,
  usage: { readonly promptTokens: number; readonly candidateTokens: number },
): LlmUsageSnapshot => ({
  calls: current.calls + 1,
  promptTokens: current.promptTokens + usage.promptTokens,
  candidateTokens: current.candidateTokens + usage.candidateTokens,
});

export const LlmUsageLive: Layer.Layer<LlmUsage> = Layer.effect(
  LlmUsage,
  Effect.gen(function* () {
    const period = yield* Ref.make(zero);
    const lifetime = yield* Ref.make(zero);
    return {
      record: (usage) =>
        Effect.andThen(
          Ref.update(period, (current) => add(current, usage)),
          Ref.update(lifetime, (current) => add(current, usage)),
        ),
      totals: () => Ref.get(lifetime),
      drain: () => Ref.getAndSet(period, zero),
    };
  }),
);
