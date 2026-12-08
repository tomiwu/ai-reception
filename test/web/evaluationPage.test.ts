import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type {
  EvaluationScoreboard,
  ScoreboardMetrics,
} from "../../src/core/evaluationScoreboard.ts";
import { evaluationPageHtml } from "../../src/web/evaluationPage.ts";

type Listener = () => unknown;

const ATTRIBUTE = /([\w-]+)(?:="([^"]*)")?/g;

const parseAttributes = (text: string): Map<string, string> =>
  new Map([...text.matchAll(ATTRIBUTE)].map(([, name, value]) => [name ?? "", value ?? ""]));

class FakeElement {
  textContent = "";
  className = "";
  colSpan = 1;
  value = "";
  checked = false;
  children: Array<FakeElement> = [];
  attributes = new Map<string, string>();
  listeners: Array<Listener> = [];
  classList = { add: () => {} };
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
  addEventListener(_type: string, listener: Listener) {
    this.listeners.push(listener);
  }
  click() {
    return Promise.all(this.listeners.map((listener) => listener()));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  // Keeps only the button and input tags. That is all the frame rows need.
  set innerHTML(html: string) {
    this.children = [...html.matchAll(/<(button|input)\b([^>]*)>/g)].map(([, tag, text]) => {
      const node = new FakeElement(tag ?? "");
      node.attributes = parseAttributes(text ?? "");
      node.checked = node.attributes.has("checked");
      node.value = node.attributes.get("value") ?? "";
      return node;
    });
  }
  querySelectorAll(selector: string): Array<FakeElement> {
    return this.children.flatMap((child) => [
      ...(matches(child, selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

// Supports tag[name="value"][name]:checked selectors only.
const matches = (node: FakeElement, selector: string): boolean => {
  const parsed = /^(\w+)((?:\[[^\]]+\])*)(:checked)?$/.exec(selector);
  if (parsed === null) {
    throw new Error(`unsupported selector: ${selector}`);
  }
  const [, tag, attributes = "", checked] = parsed;
  if (node.tag !== tag || (checked !== undefined && !node.checked)) {
    return false;
  }
  return [...parseAttributes(attributes.replaceAll(/[[\]]/g, " "))].every(
    ([name, value]) =>
      node.attributes.has(name) && (value === "" || node.attributes.get(name) === value),
  );
};

const texts = (node: FakeElement): Array<string> => [
  ...(node.textContent === "" ? [] : [node.textContent]),
  ...node.children.flatMap(texts),
];

const find = (node: FakeElement, tag: string): Array<FakeElement> => [
  ...(node.tag === tag ? [node] : []),
  ...node.children.flatMap((child) => find(child, tag)),
];

type Post = { readonly url: string; readonly body: unknown };

const runPage = async (frames: ReadonlyArray<unknown>, board: unknown = { windows: [] }) => {
  const elements = new Map<string, FakeElement>();
  const byId = (id: string) => {
    const found = elements.get(id) ?? new FakeElement("div");
    elements.set(id, found);
    return found;
  };
  const posts: Array<Post> = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(init.body ?? "null") });
    }
    return {
      ok: true,
      json: async () =>
        url.startsWith("/api/evaluation/scoreboard")
          ? board
          : url.startsWith("/api/evaluation/frames?")
            ? frames
            : { frameCount: 0 },
    };
  };
  const script = /<script>([\s\S]*)<\/script>/.exec(evaluationPageHtml)?.[1] ?? "";
  runInNewContext(script, {
    document: { getElementById: byId, createElement: (tag: string) => new FakeElement(tag) },
    fetch,
    URLSearchParams,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { byId, posts };
};

const renderScoreboard = async (board: EvaluationScoreboard): Promise<FakeElement> =>
  (await runPage([], board)).byId("scoreboard");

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

const ratedFrame = {
  frameId: "1000",
  at: 1000,
  disagreement: false,
  evaluators: {
    yolox: { waitingGuest: true, staffPresent: false },
    flashLite: { waitingGuest: true, staffPresent: false },
    decision1: { waitingGuest: true, staffPresent: false },
  },
  rating: {
    truth: { waitingGuest: true, staffPresent: false },
    evaluators: {
      yolox: { correct: true },
      flash_lite: { correct: true },
      decision1: { correct: true },
    },
  },
};

const firstRow = async () => {
  const page = await runPage([ratedFrame]);
  const row = page.byId("rows").children[0] ?? new FakeElement("tr");
  const one = (selector: string) => row.querySelector(selector) ?? new FakeElement("missing");
  const setWaitingGuest = (yes: boolean) => {
    one('input[name="wg-1000"][value="1"]').checked = yes;
    one('input[name="wg-1000"][value="0"]').checked = !yes;
  };
  const save = async () => {
    await one("button[data-save]").click();
    return page.posts.at(-1)?.body;
  };
  return { one, setWaitingGuest, save };
};

describe("evaluation page ratings", () => {
  it("shows the stored marks and sends them again when the truth does not change", async () => {
    const row = await firstRow();
    expect(
      row.one('button[data-eval-mark="yolox"][aria-pressed="true"]').getAttribute("data-correct"),
    ).toBe("1");
    expect(await row.save()).toEqual({
      truth: { waitingGuest: true, staffPresent: false },
      evaluators: ratedFrame.rating.evaluators,
    });
  });

  it("does not send stored marks when the rater changes the truth", async () => {
    const row = await firstRow();
    row.setWaitingGuest(false);
    expect(await row.save()).toEqual({
      truth: { waitingGuest: false, staffPresent: false },
      evaluators: {},
    });
  });

  it("sends the marks that the rater clicks", async () => {
    const row = await firstRow();
    row.setWaitingGuest(false);
    await row.one('button[data-eval-mark="yolox"][data-correct="0"]').click();
    expect(await row.save()).toEqual({
      truth: { waitingGuest: false, staffPresent: false },
      evaluators: { yolox: { correct: false } },
    });
  });
});
