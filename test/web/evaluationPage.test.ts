import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type {
  EvaluationScoreboard,
  ScoreboardMetrics,
} from "../../src/core/evaluationScoreboard.ts";
import { evaluationPageHtml } from "../../src/web/evaluationPage.ts";

class FakeElement {
  textContent = "";
  className = "";
  colSpan = 1;
  value = "";
  checked = false;
  children: Array<FakeElement> = [];
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...nodes: Array<FakeElement>) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Array<FakeElement>) {
    this.children = nodes;
  }
  addEventListener() {}
}

const texts = (node: FakeElement): Array<string> => [
  ...(node.textContent === "" ? [] : [node.textContent]),
  ...node.children.flatMap(texts),
];

const find = (node: FakeElement, tag: string): Array<FakeElement> => [
  ...(node.tag === tag ? [node] : []),
  ...node.children.flatMap((child) => find(child, tag)),
];

const renderScoreboard = async (board: EvaluationScoreboard): Promise<FakeElement> => {
  const elements = new Map<string, FakeElement>();
  const byId = (id: string) => {
    const found = elements.get(id) ?? new FakeElement("div");
    elements.set(id, found);
    return found;
  };
  const fetch = async (url: string) => ({
    json: async () => (url.startsWith("/api/evaluation/scoreboard") ? board : []),
  });
  const script = /<script>([\s\S]*)<\/script>/.exec(evaluationPageHtml)?.[1] ?? "";
  runInNewContext(script, {
    document: { getElementById: byId, createElement: (tag: string) => new FakeElement(tag) },
    fetch,
    URLSearchParams,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return byId("scoreboard");
};

const metrics: ScoreboardMetrics = {
  empty: false,
  ratedRows: 4,
  accuracy: 0.5,
  missedWaitingGuests: 1,
  falseAlerts: 1,
  latencyP50Ms: 20,
  latencyP95Ms: 100,
  callsPerDay: 0.5714,
  costPerDayUsd: 0.00019,
};

const emptyMetrics: ScoreboardMetrics = {
  empty: true,
  ratedRows: 0,
  accuracy: null,
  missedWaitingGuests: 0,
  falseAlerts: 0,
  latencyP50Ms: null,
  latencyP95Ms: null,
  callsPerDay: null,
  costPerDayUsd: null,
};

describe("evaluation page scoreboard", () => {
  it("shows the metrics of each group and an empty state for an empty window", async () => {
    const scoreboard = await renderScoreboard({
      windows: [
        { window: "day", empty: true, byEvaluator: [], byVersion: [] },
        {
          window: "week",
          empty: false,
          byEvaluator: [
            { id: "flash_lite", label: "Flash-Lite", metrics },
            { id: "decision1", label: "Decision 1", metrics: emptyMetrics },
          ],
          byVersion: [{ id: "prompt:<b>v2</b>", label: "Prompt <b>v2</b>", metrics }],
        },
      ],
    });
    const [day, week] = scoreboard.children;
    expect(day === undefined ? [] : texts(day)).toEqual([
      "Last 24 hours",
      "No rated rows in this window.",
    ]);
    const weekTexts = week === undefined ? [] : texts(week);
    expect(weekTexts).toContain("Last 7 days");
    expect(weekTexts).toEqual(
      expect.arrayContaining([
        "Flash-Lite",
        "4",
        "50.0%",
        "1",
        "20 ms",
        "100 ms",
        "0.57",
        "0.0002",
      ]),
    );
    expect(weekTexts).toContain("No rated rows");
    // A version id is shown as text. The page does not parse it as HTML.
    expect(weekTexts).toContain("Prompt <b>v2</b>");
    expect(week === undefined ? [] : find(week, "table")).toHaveLength(2);
  });
});
