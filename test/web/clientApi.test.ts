import { readFileSync } from "node:fs";
import { createServer, get as httpGet } from "node:http";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Logger,
  Option,
  Queue,
  Redacted,
  Ref,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { AlertPhotoConfirmPassLive } from "../../src/app/AlertPhotoConfirm.ts";
import { ReceptionStateServiceLive } from "../../src/app/ReceptionStateService.ts";
import { runReception } from "../../src/app/reception.ts";
import { visitSettingsFrom } from "../../src/app/service.ts";
import { VisitStateStoreMemory } from "../../src/app/VisitStateStore.ts";
import { visitGateTestLayer } from "../helpers/visitTestLayers.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { Occupancy } from "../../src/core/visit.ts";
import { FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import { FrameStreamStatusLive } from "../../src/frames/FrameStreamStatus.ts";
import { LatestFrame, LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import { EvaluationRatingsStoreLive } from "../../src/label/EvaluationRatingsStore.ts";
import { EvaluationReplayNoop } from "../../src/label/EvaluationReplay.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { makeLabelStore } from "../../src/label/LabelStore.ts";
import { LlmReplayBudgetLive } from "../../src/label/LlmReplayBudget.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { ShadowEvaluationNoop } from "../../src/label/ShadowEvaluation.ts";
import { NotifierTestLive, NotifierTestRecorder } from "../../src/notify/NotifierTest.ts";
import { ReviewNoop } from "../../src/notify/Review.ts";
import { TelegramClient, type TelegramClientService } from "../../src/notify/TelegramClient.ts";
import { ActiveVisit, UpdatesLive } from "../../src/notify/Updates.ts";
import { ClientApiEventsLive } from "../../src/web/api/ClientApiEvents.ts";
import { ClientFeedbackLive } from "../../src/web/api/ClientFeedback.ts";
import { FeedbackSinkLogLive } from "../../src/web/api/FeedbackSink.ts";
import {
  AlertSchema,
  ClientAlertEndSchema,
  ClientStateEventSchema,
  FeedbackBodySchema,
} from "../../src/web/api/schemas.ts";
import { LiveOperatorSettingsTest } from "../../src/config/LiveOperatorSettings.ts";
import { AllRoutes } from "../../src/web/server.ts";
import { DashboardLoginGuardLive } from "../../src/web/settings/loginGuard.ts";
import { DashboardSessionsLive } from "../../src/web/settings/sessions.ts";

const clientToken = "example-bar-api-token-24chars-min";
const bearer = { Authorization: `Bearer ${clientToken}` };
const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const baseSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  frameSeconds: 2,
  snapshotTimeoutSeconds: 5,
  // Short times in seconds keep the visit tests fast with real time.
  waitSeconds: 0.2,
  visitGoneSeconds: 0.2,
  visitReopenCooldownSeconds: 0.2,
  reminderSeconds: 0.5,
  maxReminders: 5,
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  tz: "UTC",
  httpPort: 8080,
  logLevel: "info",
  guestZone: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
  cropMaxSide: 512,
  geminiApiKey: Redacted.make("example-gemini-key"),
  geminiModel: "gemini-flash-lite-latest",
  geminiBaseUrl: new URL("https://generativelanguage.googleapis.com/"),
  llmTimeoutSeconds: 15,
  motionThreshold: 6,
  maxLabelAgeSeconds: 60,
  llmMaxCallsPerMinute: 12,
  personFilter: "off",
  labelStore: "off",
  clientToken: Redacted.make(clientToken),
};

const telegramSilent: TelegramClientService = {
  sendMessage: () => Effect.succeed({ messageId: 1 }),
  sendPhoto: () => Effect.succeed({ messageId: 1 }),
  sendReply: () => Effect.void,
  editMessageText: () => Effect.void,
  editMessageCaption: () => Effect.void,
  editMessageReplyMarkup: () => Effect.void,
  answerCallbackQuery: () => Effect.void,
  getUpdates: () => Effect.succeed([]),
};

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/client-api", name), "utf8"));

// The real server on port 0 with fakes for the camera, the labeler and Telegram.
const makeServer = (settings: Settings, logs: Array<string>) => {
  const activeVisit = Layer.effect(ActiveVisit, Ref.make(Option.none<string>()));
  const config = Layer.succeed(SettingsConfig, settings);
  const shared = Layer.mergeAll(
    config,
    activeVisit,
    VisitStateStoreMemory,
    visitGateTestLayer,
    ReceptionStateServiceLive({
      occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
      staff: {
        minConfidence: 0.5,
      },
      hasStaffZone: false,
    }),
  );
  const services = Layer.mergeAll(
    FrameStreamStatusLive,
    FrameSourceTest([{ jpeg: tinyJpeg, at: 1 }]),
    makeGatedLabeler().pipe(
      Layer.provide(
        Layer.mergeAll(
          LabelerTest([]),
          PersonDetectorTest([]),
          LocalClassifierNoop,
          FaceBlurNoop,
          ShadowEvaluationNoop,
          LlmReplayBudgetLive.pipe(Layer.provide(config)),
        ),
      ),
    ),
    LatestFrameLive,
    ClientApiEventsLive,
    ClientFeedbackLive,
    FeedbackSinkLogLive,
    NotifierTestLive,
    AlertPhotoConfirmPassLive,
    ReviewNoop,
    UpdatesLive.pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(TelegramClient, telegramSilent), ReviewNoop)),
    ),
    Logger.layer([
      Logger.map(Logger.formatJson, (line) => {
        logs.push(line);
      }),
    ]),
    LiveOperatorSettingsTest,
    DashboardSessionsLive,
    DashboardLoginGuardLive,
    EvaluationRatingsStoreLive,
    makeLabelStore(),
    FaceBlurNoop,
    EvaluationReplayNoop,
  ).pipe(Layer.provideMerge(shared));
  return HttpRouter.serve(AllRoutes, { disableListenLog: true }).pipe(
    Layer.provideMerge(services),
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
  );
};

type Ctx = Layer.Success<ReturnType<typeof makeServer>>;

const withServer = <E>(
  settings: Settings,
  run: (origin: string, logs: Array<string>) => Effect.Effect<void, E, Ctx | Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const context = yield* Layer.build(makeServer(settings, logs));
      const origin = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address);
      yield* run(origin, logs).pipe(Effect.provide(context));
    }),
  );

const request = (url: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, init);
    return { status: response.status, headers: response.headers, text: await response.text() };
  });

const postFeedback = (origin: string, alertId: string, body: unknown) =>
  request(`${origin}/api/v1/alerts/${alertId}/feedback`, {
    method: "POST",
    headers: { ...bearer, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

type SseEvent = { readonly id: string; readonly event: string; readonly data: unknown };

const parseSse = (text: string): Array<SseEvent> =>
  text
    .split("\n\n")
    .filter((block) => block.startsWith("id: "))
    .map((block) => {
      const field = (name: string) =>
        block
          .split("\n")
          .find((line) => line.startsWith(`${name}: `))
          ?.slice(name.length + 2) ?? "";
      return { id: field("id"), event: field("event"), data: JSON.parse(field("data")) };
    });

// Collects the SSE events of one connection until the scope closes.
const openSse = (url: string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ text: () => string; close: () => void }>((resolve, reject) => {
          let text = "";
          const req = httpGet(url, { headers: bearer }, (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              text += chunk;
            });
            resolve({ text: () => text, close: () => req.destroy() });
          });
          req.on("error", reject);
        }),
    ),
    (session) => Effect.sync(() => session.close()),
  );

const eventsOf = (session: { text: () => string }, name: string) =>
  parseSse(session.text()).filter((item) => item.event === name);

const waitForEvent = (session: { text: () => string }, name: string, count = 1) =>
  Effect.suspend(() => {
    const found = eventsOf(session, name);
    return found.length >= count ? Effect.succeed(found) : Effect.fail("not yet");
  }).pipe(Effect.retry(Schedule.spaced("20 millis")), Effect.timeout("5 seconds"));

const firstState = (origin: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const session = yield* openSse(`${origin}/api/v1/events`);
      const [state] = yield* waitForEvent(session, "state");
      return Schema.decodeUnknownSync(ClientStateEventSchema)(state?.data);
    }),
  );

const decodeAlert = Schema.decodeUnknownSync(AlertSchema);
const decodeAlertEnd = Schema.decodeUnknownSync(ClientAlertEndSchema);

// Runs the visit machine. The test puts zone occupancy into the queue.
const startReception = Effect.gen(function* () {
  const occupancy = yield* Queue.unbounded<Occupancy>();
  yield* Effect.forkScoped(
    runReception({
      settings: visitSettingsFrom(baseSettings),
      occupancy: Stream.fromQueue(occupancy),
      camera: Stream.never,
    }).pipe(Effect.provide(VisitStateStoreMemory)),
  );
  const guest = (present: boolean) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      Queue.offer(occupancy, { guest: present, staff: false, at }),
    );
  return { guest };
}).pipe(Effect.provide(visitGateTestLayer));

const notifierCalls = Effect.flatMap(NotifierTestRecorder, (recorder) => recorder.calls);

describe("client API", () => {
  it.effect("parses the contract fixtures with the schemas", () =>
    Effect.sync(() => {
      const decodeState = Schema.decodeUnknownSync(ClientStateEventSchema);
      const decodeBody = Schema.decodeUnknownSync(FeedbackBodySchema);
      decodeState(fixture("state-guest-waiting.json"));
      decodeState(fixture("state-empty.json"));
      decodeAlert(fixture("alert.json"));
      for (const reason of ["acknowledged", "served", "left", "dismissed"]) {
        expect(decodeAlertEnd(fixture(`alert-end-${reason}.json`)).reason).toBe(reason);
      }
      for (const name of ["coming", "not-important", "false-alert"]) {
        decodeBody(fixture(`feedback-${name}.json`));
      }
    }),
  );

  it.live("gives 404 on every path when the client token is not set", () =>
    withServer({ ...baseSettings, clientToken: undefined }, (origin) =>
      Effect.gen(function* () {
        expect((yield* request(`${origin}/api/v1/events`, { headers: bearer })).status).toBe(404);
        expect((yield* request(`${origin}/api/v1/snapshot.jpg`, { headers: bearer })).status).toBe(
          404,
        );
        const body = fixture("feedback-coming.json");
        expect((yield* postFeedback(origin, "visit-1", body)).status).toBe(404);
      }),
    ),
  );

  it.live("gives 401 without a token, with a wrong token and with another scheme", () =>
    withServer(baseSettings, (origin) =>
      Effect.gen(function* () {
        const url = `${origin}/api/v1/snapshot.jpg`;
        for (const authorization of [
          undefined,
          `Bearer ${clientToken}x`,
          "Bearer wrong-token-value-123456789",
          `Basic ${clientToken}`,
        ]) {
          const headers = authorization === undefined ? {} : { Authorization: authorization };
          const response = yield* request(url, { headers });
          expect(response.status).toBe(401);
          expect(response.text).not.toContain(clientToken);
        }
      }),
    ),
  );

  it.live("gives the latest frame, and 503 when it is old or missing", () =>
    withServer(baseSettings, (origin) =>
      Effect.gen(function* () {
        const latest = yield* LatestFrame;
        const url = `${origin}/api/v1/snapshot.jpg`;
        expect((yield* request(url, { headers: bearer })).status).toBe(503);

        const at = yield* Clock.currentTimeMillis;
        yield* Ref.set(latest, Option.some({ jpeg: tinyJpeg, at }));
        const fresh = yield* request(url, { headers: bearer });
        expect(fresh.status).toBe(200);
        expect(fresh.headers.get("content-type")).toBe("image/jpeg");
        expect(fresh.headers.get("cache-control")).toBe("no-store");
        expect(fresh.headers.get("x-frame-at")).toBe(new Date(at).toISOString());

        yield* Ref.set(latest, Option.some({ jpeg: tinyJpeg, at: at - 31_000 }));
        expect((yield* request(url, { headers: bearer })).status).toBe(503);
      }),
    ),
  );

  it.live("gives 400 for a bad body and 409 for an unknown alert", () =>
    withServer(baseSettings, (origin) =>
      Effect.gen(function* () {
        const coming = { action: "coming", client: "bar-staff-pc", at: "2026-01-15T10:04:00Z" };
        for (const body of [
          "{",
          { ...coming, action: "maybe" },
          { ...coming, client: "" },
          { ...coming, at: "not a time" },
        ]) {
          expect((yield* postFeedback(origin, "visit-1", body)).status).toBe(400);
        }
        expect((yield* postFeedback(origin, "visit-1", coming)).status).toBe(409);
      }),
    ),
  );

  it.live(
    "streams state, alert and alert-end; coming stops reminders; reconnect gets the alert",
    () =>
      withServer(baseSettings, (origin) =>
        Effect.gen(function* () {
          const reception = yield* startReception;
          const sse = yield* openSse(`${origin}/api/v1/events`);
          const [state] = yield* waitForEvent(sse, "state");
          expect(state?.data).toMatchObject({ state: "EMPTY", alert: null });
          expect(state?.id).toMatch(/^[0-9a-f-]+-\d+$/);

          yield* reception.guest(true);
          const [first] = yield* waitForEvent(sse, "alert");
          const alert = decodeAlert(first?.data);
          expect(alert).toMatchObject({ reminders: 0, acknowledgedBy: null });

          const coming = fixture("feedback-coming.json");
          expect((yield* postFeedback(origin, alert.alertId, coming)).status).toBe(204);
          const [end] = yield* waitForEvent(sse, "alert-end");
          expect(decodeAlertEnd(end?.data)).toMatchObject({
            alertId: alert.alertId,
            reason: "acknowledged",
            by: "bar-staff-pc",
          });
          // The same press again has no second effect, also after the alert ended.
          expect((yield* postFeedback(origin, alert.alertId, coming)).status).toBe(204);
          // Another press on the ended alert.
          const other = fixture("feedback-false-alert.json");
          expect((yield* postFeedback(origin, alert.alertId, other)).status).toBe(409);

          // More than two reminder intervals: no reminder after the press.
          yield* Effect.sleep(Duration.millis(1_200));
          const calls = yield* notifierCalls;
          expect(calls.filter((call) => call._tag === "sendReminder")).toEqual([]);
          const edits = calls.flatMap((call) => (call._tag === "edit" ? [call.kind] : []));
          expect(edits).toEqual([
            { _tag: "Coming", name: "bar-staff-pc", atMillis: expect.any(Number) },
          ]);
          expect(eventsOf(sse, "alert")).toHaveLength(1);

          const again = yield* firstState(origin);
          expect(again.state).toBe("EMPTY");
          expect(again.alert).toBeNull();

          yield* reception.guest(false);
          expect((yield* firstState(origin)).alert).toBeNull();

          const ids = parseSse(sse.text()).map((item) => Number(item.id.split("-").at(-1)));
          expect(ids).toEqual([...ids].sort((a, b) => a - b));
        }),
      ),
    15_000,
  );

  it.live(
    "sends a reminder alert in seconds; not_important stops reminders and logs one press",
    () =>
      withServer(baseSettings, (origin, logs) =>
        Effect.gen(function* () {
          const reception = yield* startReception;
          const sse = yield* openSse(`${origin}/api/v1/events`);
          yield* reception.guest(true);
          const alerts = yield* waitForEvent(sse, "alert", 2);
          const reminder = decodeAlert(alerts[1]?.data);
          expect(reminder.reminders).toBe(1);
          expect(reminder.waitSeconds).toBeLessThan(5);

          const body = fixture("feedback-not-important.json");
          expect((yield* postFeedback(origin, reminder.alertId, body)).status).toBe(204);
          expect((yield* postFeedback(origin, reminder.alertId, body)).status).toBe(204);
          const [end] = yield* waitForEvent(sse, "alert-end");
          expect(end?.data).toMatchObject({
            alertId: reminder.alertId,
            reason: "dismissed",
            by: "bar-staff-pc",
          });

          yield* Effect.sleep(Duration.millis(1_200));
          const calls = yield* notifierCalls;
          expect(calls.filter((call) => call._tag === "sendReminder")).toHaveLength(1);
          expect(calls.filter((call) => call._tag === "edit")).toEqual([]);
          expect(eventsOf(sse, "alert")).toHaveLength(2);
          expect(eventsOf(sse, "alert-end")).toHaveLength(1);

          const presses = logs.filter((line) => line.includes("alert_feedback"));
          expect(presses).toHaveLength(1);
          expect(presses[0]).toContain("bar_app");
          // The request log works, and no log line has the token (T10).
          expect(logs.some((line) => line.includes("/api/v1/alerts/"))).toBe(true);
          expect(logs.filter((line) => line.includes(clientToken))).toEqual([]);
        }),
      ),
    15_000,
  );
});
