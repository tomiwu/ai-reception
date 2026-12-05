import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { LlmUsage, LlmUsageLive } from "../../src/label/LlmUsage.ts";

describe("LlmUsage", () => {
  it.effect("drain sets the period totals to zero but not the totals since the start", () =>
    Effect.gen(function* () {
      const usage = yield* LlmUsage;
      yield* usage.record({ promptTokens: 100, candidateTokens: 10 });
      const before = yield* usage.totals();
      assert.deepStrictEqual(yield* usage.drain(), {
        calls: 1,
        promptTokens: 100,
        candidateTokens: 10,
      });
      yield* usage.record({ promptTokens: 50, candidateTokens: 5 });
      const after = yield* usage.totals();
      assert.strictEqual(after.promptTokens - before.promptTokens, 50);
      assert.strictEqual(after.candidateTokens - before.candidateTokens, 5);
      assert.deepStrictEqual(yield* usage.drain(), {
        calls: 1,
        promptTokens: 50,
        candidateTokens: 5,
      });
    }).pipe(Effect.provide(LlmUsageLive)),
  );
});
