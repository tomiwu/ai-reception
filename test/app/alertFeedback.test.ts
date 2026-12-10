import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, PubSub, Redacted, Stream } from "effect";
import { TestClock } from "effect/testing";
import { AlertFrames, AlertFramesLive } from "../../src/app/AlertFrames.ts";
import { AlertOutcomeService, AlertOutcomeServiceLive } from "../../src/app/AlertOutcomeService.ts";
import {
  ReceptionStateService,
  type ZoneChangeEvent,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { StoredFeedback } from "../../src/core/feedback.ts";
import type { ReceptionState } from "../../src/core/receptionState.ts";
import { LabelStore, type LabelStoreHumanInput } from "../../src/label/LabelStore.ts";
import { FeedbackSink, FeedbackSinkLive } from "../../src/web/api/FeedbackSink.ts";

const settings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  outcomeWindowSeconds: 300,
  outcomeWeightFullSeconds: 60,
  outcomeWeightMin: 0.2,
};

const WAIT_START = 90_000;
const ALERT_AT = 100_000;
const ALERT_ID = `visit-${ALERT_AT}`;
const FRAMES = [90_000, 92_000, 94_000, 96_000, 98_000, 100_000];

type Written = {
  readonly feedback: Array<StoredFeedback>;
  readonly human: Array<LabelStoreHumanInput>;
};

// An in-memory label store. Each frame has the LLM guest count `llmGuest`.
const fakeStore = (written: Written, llmGuest: number) =>
  Layer.succeed(LabelStore, {
    save: () => Effect.void,
    saveHuman: (input) => Effect.sync(() => void written.human.push(input)),
    saveFeedback: (input) => Effect.sync(() => void written.feedback.push(input)),
    read: () =>
      Effect.succeed([
        {
          zone: "guest",
          persons: llmGuest,
          confidence: 0.9,
          model: "test-model",
          reused: false,
          at: ALERT_AT,
          labelSource: "llm",
        },
      ]),
    list: () => Effect.succeed([]),
    readFrameJpeg: () => Effect.succeed(undefined),
    runRetention: () => Effect.void,
  });

const fakeReception = (changes: PubSub.PubSub<ZoneChangeEvent>) =>
  Layer.succeed(ReceptionStateService, {
    current: Effect.die("not used"),
    changes: Stream.fromPubSub(changes),
    occupancy: Stream.empty,
    observe: () => Effect.void,
  });

const servicesLayer = (written: Written, changes: PubSub.PubSub<ZoneChangeEvent>, llmGuest = 1) =>
  FeedbackSinkLive.pipe(
    Layer.provideMerge(AlertOutcomeServiceLive),
    Layer.provideMerge(AlertFramesLive),
    Layer.provide(
      Layer.mergeAll(
        fakeStore(written, llmGuest),
        fakeReception(changes),
        Layer.succeed(SettingsConfig, settings),
      ),
    ),
  );

// Frames of the wait, then the alert. The background fibers start before the first change.
const startAlert = Effect.gen(function* () {
  yield* TestClock.setTime(ALERT_AT);
  const frames = yield* AlertFrames;
  for (const at of FRAMES) {
    yield* frames.noteFrame(at);
  }
  yield* (yield* AlertOutcomeService).start(ALERT_ID, WAIT_START, ALERT_AT);
  yield* Effect.yieldNow;
});

const change = (seconds: number, state: ReceptionState): ZoneChangeEvent => ({
  at: ALERT_AT + seconds * 1_000,
  zone: state === "EMPTY" || state === "GUEST_WAITING" ? "guest" : "staff",
  change: state === "EMPTY" ? "empty" : "occupied",
  state,
});

const frameIds = FRAMES.map(String);

describe("AlertFrames", () => {
  it.effect("keeps the last 10 frames from the wait start to the alert", () =>
    Effect.gen(function* () {
      const frames = yield* AlertFrames;
      for (let at = 0; at <= 40_000; at += 2_000) {
        yield* frames.noteFrame(at);
      }
      yield* frames.markAlert("visit-30000", 10_000, 30_000);
      yield* frames.markAlert("visit-40000", 38_000, 40_000);
      expect(yield* frames.frameIds("visit-30000")).toEqual([
        "22000",
        "24000",
        "26000",
        "28000",
        "30000",
      ]);
      expect(yield* frames.frameIds("visit-40000")).toEqual(["38000", "40000"]);
      expect(yield* frames.frameIds("visit-1")).toEqual([]);
    }).pipe(Effect.provide(AlertFramesLive)),
  );
});

const outcomeCases: ReadonlyArray<{
  readonly name: string;
  readonly run: (
    changes: PubSub.PubSub<ZoneChangeEvent>,
  ) => Effect.Effect<void, never, AlertOutcomeService | FeedbackSink>;
  readonly outcome: Partial<StoredFeedback> | undefined;
  readonly implicitLabels: number;
}> = [
  {
    name: "useful by staff zone",
    run: (changes) => PubSub.publish(changes, change(30, "STAFF_ONLY")),
    outcome: { outcome: "useful", staffArrivalSeconds: 30, outcomeWeight: 1 },
    implicitLabels: FRAMES.length,
  },
  {
    name: "useful by SERVING with a lower weight",
    run: (changes) => PubSub.publish(changes, change(180, "SERVING")),
    outcome: { outcome: "useful", staffArrivalSeconds: 180, outcomeWeight: 0.6 },
    implicitLabels: FRAMES.length,
  },
  {
    name: "missed",
    run: (_changes) =>
      Effect.flatMap(AlertOutcomeService, (outcome) => outcome.noteVisitGone(ALERT_ID)),
    outcome: { outcome: "missed" },
    implicitLabels: 0,
  },
  {
    name: "unknown at the window end",
    run: (changes) =>
      Effect.andThen(
        PubSub.publish(changes, change(10, "GUEST_WAITING")),
        TestClock.adjust(300_000),
      ),
    outcome: { outcome: "unknown" },
    implicitLabels: 0,
  },
  {
    name: "no outcome after an explicit false_alert",
    run: (changes) =>
      Effect.gen(function* () {
        yield* (yield* FeedbackSink).record({
          alertId: ALERT_ID,
          action: "false_alert",
          channel: "bar_app",
          by: "bar-pc",
          at: ALERT_AT + 5_000,
        });
        yield* PubSub.publish(changes, change(40, "SERVING"));
        yield* TestClock.adjust(300_000);
      }),
    outcome: undefined,
    implicitLabels: 0,
  },
];

describe("AlertOutcomeService", () => {
  it.effect.each(outcomeCases)("$name", ({ run, outcome, implicitLabels }) =>
    Effect.gen(function* () {
      const written: Written = { feedback: [], human: [] };
      const changes = yield* PubSub.unbounded<ZoneChangeEvent>();
      yield* Effect.gen(function* () {
        yield* startAlert;
        yield* run(changes);
        yield* Effect.yieldNow;
        // A second window end gives no second outcome.
        yield* TestClock.adjust(600_000);
      }).pipe(Effect.provide(servicesLayer(written, changes)));

      const outcomes = written.feedback.filter((row) => row.action === "outcome");
      if (outcome === undefined) {
        expect(outcomes).toEqual([]);
      } else {
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          alertId: ALERT_ID,
          frameIds,
          source: "human_implicit",
          channel: "service",
          ...outcome,
        });
      }
      const implicit = written.human.filter((row) => row.source === "human_implicit");
      expect(implicit).toHaveLength(implicitLabels);
      for (const label of implicit) {
        expect(label).toMatchObject({ zone: "guest", persons: 1, verdict: "correct" });
      }
    }),
  );
});

describe("FeedbackSink", () => {
  const press = (
    action: "coming" | "not_important" | "false_alert" | "correct_alert",
    channel: "telegram" | "bar_app",
    llmGuest: number,
  ) =>
    Effect.gen(function* () {
      const written: Written = { feedback: [], human: [] };
      const changes = yield* PubSub.unbounded<ZoneChangeEvent>();
      yield* Effect.gen(function* () {
        yield* startAlert;
        yield* (yield* FeedbackSink).record({
          alertId: ALERT_ID,
          action,
          channel,
          by: "staff",
          at: ALERT_AT + 1_000,
        });
      }).pipe(Effect.provide(servicesLayer(written, changes, llmGuest)));
      return written;
    });

  it.effect("Telegram and bar app presses give the same record shape", () =>
    Effect.gen(function* () {
      const telegram = yield* press("false_alert", "telegram", 1);
      const bar = yield* press("false_alert", "bar_app", 1);
      expect(telegram.feedback).toEqual([
        {
          alertId: ALERT_ID,
          frameIds,
          action: "false_alert",
          source: "human_explicit",
          channel: "telegram",
          by: "staff",
          at: ALERT_AT + 1_000,
        },
      ]);
      expect(bar.feedback).toEqual([{ ...telegram.feedback[0], channel: "bar_app" }]);
    }),
  );

  it.effect("false_alert records staff present when the photo has a guest", () =>
    Effect.gen(function* () {
      const written = yield* press("false_alert", "bar_app", 2);
      expect(written.human.map((row) => row.frameId).sort()).toEqual([...frameIds].sort());
      for (const frameId of frameIds) {
        expect(written.human).toContainEqual({
          frameId,
          zone: "staff",
          verdict: "wrong",
          persons: 1,
          by: "staff",
          source: "human_explicit",
          channel: "bar_app",
          at: ALERT_AT + 1_000,
        });
      }
      expect(written.human.some((row) => row.zone === "guest")).toBe(false);
    }),
  );

  it.effect("false_alert still writes guest 0 when the photo has no guest", () =>
    Effect.gen(function* () {
      const written = yield* press("false_alert", "bar_app", 0);
      for (const row of written.human) {
        expect(row).toMatchObject({ zone: "guest", verdict: "wrong", persons: 0 });
      }
    }),
  );

  it.effect("coming and correct_alert confirm the guest only when the LLM saw one", () =>
    Effect.gen(function* () {
      for (const action of ["coming", "correct_alert"] as const) {
        const seen = yield* press(action, "telegram", 2);
        expect(seen.human).toHaveLength(FRAMES.length);
        expect(seen.human[0]).toMatchObject({ verdict: "correct", persons: 2 });
        expect((yield* press(action, "telegram", 0)).human).toEqual([]);
      }
      expect((yield* press("not_important", "bar_app", 1)).human).toEqual([]);
    }),
  );
});
