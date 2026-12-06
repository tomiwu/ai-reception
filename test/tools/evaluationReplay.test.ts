import { describe, expect, it } from "vitest";
import { GEMINI_PROMPT_VERSION_ID } from "../../src/label/gemini/GeminiLabeler.ts";
import { parseReplayArgs } from "../../src/tools/evaluationReplay.ts";

const draftQuestions = JSON.stringify([
  {
    id: "waiting_guest",
    text: "Is one guest waiting at the counter?",
    enabled: true,
    role: "alert_gate",
  },
]);

describe("parseReplayArgs", () => {
  it("reads a Flash-Lite draft prompt and a stored prompt version", () => {
    const draft = parseReplayArgs(["--evaluator", "flash_lite", "--draft-prompt", "Count guests."]);
    expect(draft).toEqual({
      request: { evaluator: "flash_lite", draftPrompt: "Count guests." },
    });
    const stored = parseReplayArgs(["--evaluator", "flash_lite", "--model", "gemini-test"]);
    expect(stored).toEqual({
      request: {
        evaluator: "flash_lite",
        promptVersionId: GEMINI_PROMPT_VERSION_ID,
        modelId: "gemini-test",
      },
    });
  });

  it("reads a Decision 1 draft list and leaves the live list as the default", () => {
    const draft = parseReplayArgs([
      "--evaluator",
      "decision1",
      "--draft-questions",
      draftQuestions,
    ]);
    expect(typeof draft).not.toBe("string");
    if (typeof draft !== "string") {
      expect(draft.request.evaluator).toBe("decision1");
      expect(draft.request.draftQuestions?.[0]?.id).toBe("waiting_guest");
    }
    const live = parseReplayArgs(["--evaluator", "decision1"]);
    expect(live).toEqual({ request: { evaluator: "decision1" } });
    expect(parseReplayArgs(["--evaluator", "decision1", "--draft-questions", "{"])).toContain(
      "bad",
    );
  });
});
