import { describe, expect, it } from "@effect/vitest";
import { decision1AlertDecision, noulCountsAsYes } from "../../src/core/operatorSettings.ts";
import { DEFAULT_DECISION1_QUESTIONS } from "../../src/core/decision1Questions.ts";

describe("operator settings", () => {
  it("turns noul into yes at the configured threshold", () => {
    expect(noulCountsAsYes(0.49, { noulYesMin: 0.5 })).toBe(false);
    expect(noulCountsAsYes(0.5, { noulYesMin: 0.5 })).toBe(true);
  });

  it("requires waiting guest and no staff for alert_gate send", () => {
    const thresholds = { noulYesMin: 0.5 };
    const answers = [
      { questionId: "waiting_guest", noul: 0.8 },
      { questionId: "staff_present", noul: 0.2 },
    ];
    expect(decision1AlertDecision(DEFAULT_DECISION1_QUESTIONS, answers, thresholds)).toBe("send");
    expect(
      decision1AlertDecision(
        DEFAULT_DECISION1_QUESTIONS,
        [
          { questionId: "waiting_guest", noul: 0.2 },
          { questionId: "staff_present", noul: 0.2 },
        ],
        thresholds,
      ),
    ).toBe("block");
  });
});
