import { describe, expect, it } from "vitest";
import { resolveDecision1Questions } from "../../src/core/decision1Prompt.ts";
import {
  type DecisionQuestion,
  decision1QuestionListVersionId,
} from "../../src/core/decision1Questions.ts";
import { replayQuotaMessage } from "../../src/core/evaluationReplay.ts";

describe("replay quota messages", () => {
  it("names the quota reason and says the live evaluator stays", () => {
    expect(replayQuotaMessage("daily_quota")).toContain("daily quota");
    expect(replayQuotaMessage("rate_limited")).toContain("rate limit");
    expect(replayQuotaMessage("live_busy")).toContain("live call");
    expect(replayQuotaMessage("daily_quota")).toContain("unchanged");
  });
});

describe("resolveDecision1Questions", () => {
  it("uses a draft list, a known version, or reports a missing version", () => {
    const draft: ReadonlyArray<DecisionQuestion> = [
      {
        id: "waiting_guest",
        text: "Is one guest waiting at the counter?",
        enabled: true,
        role: "alert_gate",
      },
    ];
    const resolved = resolveDecision1Questions({ draftQuestions: draft });
    expect(typeof resolved).not.toBe("string");
    if (typeof resolved !== "string") {
      expect(resolved.questionListVersionId).toBe(decision1QuestionListVersionId(draft));
    }
    expect(resolveDecision1Questions({})).toContain("missing");
    expect(resolveDecision1Questions({ questionListVersionId: "no-such" })).toContain("unknown");
  });
});
