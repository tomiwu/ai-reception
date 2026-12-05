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
  readonly snapshot: () => Effect.Effect<LlmUsageSnapshot>;
  // Gives the totals since the last drain and sets them to zero.
  readonly drain: () => Effect.Effect<LlmUsageSnapshot>;
}

export class LlmUsage extends Context.Service<LlmUsage, LlmUsageService>()("LlmUsage") {}

const zero: LlmUsageSnapshot = { calls: 0, promptTokens: 0, candidateTokens: 0 };

export const LlmUsageLive: Layer.Layer<LlmUsage> = Layer.effect(
  LlmUsage,
  Effect.map(Ref.make(zero), (totals) => ({
    record: (usage) =>
      Ref.update(totals, (current) => ({
        calls: current.calls + 1,
        promptTokens: current.promptTokens + usage.promptTokens,
        candidateTokens: current.candidateTokens + usage.candidateTokens,
      })),
    snapshot: () => Ref.get(totals),
    drain: () => Ref.getAndSet(totals, zero),
  })),
);
