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
  readonly drain: () => Effect.Effect<LlmUsageSnapshot>;
}

export class LlmUsage extends Context.Service<LlmUsage, LlmUsageService>()("LlmUsage") {}

type Totals = {
  readonly calls: number;
  readonly promptTokens: number;
  readonly candidateTokens: number;
};

export const LlmUsageLive: Layer.Layer<LlmUsage> = Layer.effect(
  LlmUsage,
  Effect.gen(function* () {
    const totals = yield* Ref.make<Totals>({
      calls: 0,
      promptTokens: 0,
      candidateTokens: 0,
    });

    return {
      record: (usage) =>
        Ref.update(totals, (current) => ({
          calls: current.calls + 1,
          promptTokens: current.promptTokens + usage.promptTokens,
          candidateTokens: current.candidateTokens + usage.candidateTokens,
        })).pipe(Effect.asVoid),
      drain: () =>
        Ref.getAndSet(totals, { calls: 0, promptTokens: 0, candidateTokens: 0 }).pipe(
          Effect.map((snapshot) => ({
            calls: snapshot.calls,
            promptTokens: snapshot.promptTokens,
            candidateTokens: snapshot.candidateTokens,
          })),
        ),
    };
  }),
);
