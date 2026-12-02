import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { dashboardPageHtml } from "../../src/web/dashboardPage.ts";
import { receptionStateUi } from "../../src/web/dashboardView.ts";

class FakeElement {
  textContent = "";
  className = "";
  children: Array<FakeElement> = [];
  readonly classes = new Set<string>(["hidden"]);
  readonly classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
  };
  append(...nodes: Array<FakeElement>) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Array<FakeElement>) {
    this.children = nodes;
  }
}

type Listener = (event: { readonly data: string }) => void;

const loadPage = () => {
  const elements = new Map<string, FakeElement>();
  const byId = (id: string) => {
    const found = elements.get(id) ?? new FakeElement();
    elements.set(id, found);
    return found;
  };
  const clock = { now: 0 };
  const timers: Array<() => void> = [];
  const listeners: Array<Listener> = [];
  const source: { onerror: () => void } = { onerror: () => {} };
  const script = /<script>([\s\S]*)<\/script>/.exec(dashboardPageHtml)?.[1] ?? "";
  runInNewContext(script, {
    document: { getElementById: byId, createElement: () => new FakeElement() },
    performance: { now: () => clock.now },
    setInterval: (callback: () => void) => timers.push(callback),
    EventSource: function EventSource() {
      return Object.assign(source, {
        addEventListener: (_name: string, listener: Listener) => listeners.push(listener),
      });
    },
  });
  return {
    byId,
    send: (data: string) => {
      for (const listener of listeners) listener({ data });
    },
    tick: (millis: number) => {
      clock.now += millis;
      for (const timer of timers) timer();
    },
    fail: () => source.onerror(),
  };
};

const state = (overrides: Record<string, unknown>) =>
  JSON.stringify({
    state: "EMPTY",
    since: null,
    waitSeconds: 0,
    guest: false,
    staff: false,
    lastFrameAt: null,
    lastLabels: [],
    llmCallsLastHour: 0,
    recent: [],
    ...overrides,
  });

const texts = (element: FakeElement) => element.children.map((child) => child.textContent);

describe("dashboard page", () => {
  it("has a CSS rule for each state colour", () => {
    for (const ui of Object.values(receptionStateUi)) {
      expect(dashboardPageHtml).toContain(`#state-tile.tile-${ui.colour} {`);
    }
  });

  it("shows the state tile and counts the wait time from the server value", () => {
    const page = loadPage();
    page.send(state({ state: "GUEST_WAITING", waitSeconds: 30, guest: true }));
    expect(page.byId("state-tile").className).toBe("tile-red pulse");
    expect(page.byId("state-code").textContent).toBe("GUEST_WAITING");
    expect(page.byId("state-text").textContent).toBe("Guest waiting");
    expect(page.byId("wait-time").textContent).toBe("00:30");
    page.tick(5_000);
    expect(page.byId("wait-time").textContent).toBe("00:35");

    page.send(state({ state: "SERVING", waitSeconds: 0 }));
    expect(page.byId("state-tile").className).toBe("tile-green");
    page.tick(5_000);
    expect(page.byId("wait-time").textContent).toBe("00:00");
  });

  it("shows camera, labels and the last 20 events, newest first", () => {
    const page = loadPage();
    const recent = Array.from({ length: 25 }, (_, index) => ({
      at: Date.UTC(2026, 5, 2, 10, 0, index),
      zone: "guest",
      change: "occupied",
      state: "GUEST_WAITING",
    }));
    page.send(
      state({
        lastFrameAt: Date.UTC(2026, 5, 2, 10, 30, 45),
        lastLabels: [
          { zone: "guest", persons: 1, confidence: 0.876, model: "fake", at: 0 },
          { zone: "staff", persons: 0, confidence: 0.9, model: "fake", at: 0 },
        ],
        recent,
      }),
    );
    expect(page.byId("camera-meta").textContent).toBe("Last frame: 12:30:45");
    expect(texts(page.byId("labels-list"))).toEqual([
      "guest: 1 person(s), confidence 0.88",
      "staff: 0 person(s), confidence 0.9",
    ]);
    const rows = page.byId("events-body").children;
    expect(rows).toHaveLength(20);
    expect(texts(rows[0] ?? new FakeElement())).toEqual([
      "12:00:24",
      "guest",
      "occupied",
      "GUEST_WAITING",
    ]);

    page.send(state({}));
    expect(page.byId("camera-meta").textContent).toBe("No frame yet");
    expect(texts(page.byId("labels-list"))).toEqual(["No labels yet"]);
  });

  it("shows the disconnect message until the next state event", () => {
    const page = loadPage();
    page.fail();
    expect(page.byId("connection-status").classes.has("hidden")).toBe(false);
    page.send(state({}));
    expect(page.byId("connection-status").classes.has("hidden")).toBe(true);
  });
});
