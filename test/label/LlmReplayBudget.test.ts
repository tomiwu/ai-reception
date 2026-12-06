import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { LlmReplayBudget, LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";

const settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  httpPort: 8080,
  labelStore: "off",
  llmMaxCallsPerMinute: 2,
  llmMaxCallsPerDay: 1,
  decision1MaxCallsPerMinute: 5,
  decision1MaxCallsPerDay: 1,
} satisfies Settings;

const layer = LlmReplayBudgetLive.pipe(Layer.provide(Layer.succeed(SettingsConfig, settings)));

describe("LlmReplayBudget", () => {
  it.effect("counts live Flash-Lite calls against the replay day cap", () =>
    Effect.gen(function* () {
      const budget = yield* LlmReplayBudget;
      const now = 1_700_000_000_000;
      yield* budget.tryLiveCall("flash_lite", now);
      const blocked = yield* budget.tryReplayCall("flash_lite", now + 1).pipe(Effect.flip);
      expect(blocked.reason).toBe("daily_quota");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("counts a replay call against the Decision 1 day cap and still lets live run", () =>
    Effect.gen(function* () {
      const budget = yield* LlmReplayBudget;
      const now = 1_700_000_000_000;
      yield* budget.tryReplayCall("decision1", now);
      const blocked = yield* budget.tryLiveCall("decision1", now + 1).pipe(Effect.flip);
      expect(blocked.reason).toBe("daily_quota");
      yield* budget.tryLiveCall("flash_lite", now);
      expect(yield* budget.callTimes("flash_lite")).toEqual([now]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stops replay while a live call is in flight and does not block the live call", () =>
    Effect.gen(function* () {
      const budget = yield* LlmReplayBudget;
      const now = 1_700_000_000_000;
      const held = yield* budget.withLiveSlot(Effect.succeed("sent"));
      expect(held).toBe("sent");
      yield* budget.tryReplayCall("flash_lite", now);
      const during = yield* budget
        .withLiveSlot(budget.tryReplayCall("flash_lite", now + 1))
        .pipe(Effect.flip);
      expect(during.reason).toBe("live_busy");
      const after = yield* budget.tryReplayCall("flash_lite", now + 2).pipe(Effect.flip);
      expect(after.reason).toBe("daily_quota");
      yield* budget.tryLiveCall("flash_lite", now + 3);
    }).pipe(Effect.provide(layer)),
  );
});
