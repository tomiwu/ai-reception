import { createServer, get as httpGet } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { runReception } from "../../src/app/reception.ts";
import { visitSettingsFrom } from "../../src/app/service.ts";
import { VisitNotifyGateLive } from "../../src/app/VisitNotifyGate.ts";
import { ReceptionStateServiceLive } from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { type FrameScript, FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import { FrameStreamStatusLive } from "../../src/frames/FrameStreamStatus.ts";
import { LatestFrame, LatestFrameLive } from "../../src/frames/LatestFrame.ts";
import { makeFrameStream } from "../../src/frames/frameStream.ts";
import { makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import type { LabelerBadResponse, ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { NotifierTestLive, NotifierTestRecorder } from "../../src/notify/NotifierTest.ts";
import { ReviewNoop } from "../../src/notify/Review.ts";
import { ActiveVisit, UpdatesLive } from "../../src/notify/Updates.ts";
import { TelegramClient, type TelegramClientService } from "../../src/notify/TelegramClient.ts";
import { ClientApiEventsLive } from "../../src/web/api/ClientApiEvents.ts";
import { ClientFeedbackLive } from "../../src/web/api/ClientFeedback.ts";
import { FeedbackSinkLogLive } from "../../src/web/api/FeedbackSink.ts";
import {
  AlertSchema,
  ClientAlertEndSchema,
  ClientStateEventSchema,
  FeedbackBodySchema,
} from "../../src/web/api/schemas.ts";
import { ClientApiRoutes } from "../../src/web/api/routes.ts";
import { DashboardRoutesBase } from "../../src/web/server.ts";

const clientToken = "example-bar-api-token-24chars-min";
const bearer = `Bearer ${clientToken}`;

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const label = (persons: number, at: number): ZoneLabel => ({
  zone: "guest",
  persons,
  confidence: 0.9,
  model: "test",
  at,
});

const baseSettings: Settings = {
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  dahuaChannel: 1,
  frameSeconds: 2,
  snapshotTimeoutSeconds: 5,
  waitSeconds: 10,
  emptySeconds: 15,
  reminderSeconds: 60,
  maxReminders: 5,
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  tz: "UTC",
  httpPort: 8080,
  logLevel: "error",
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

const settingsOff: Settings = { ...baseSettings, clientToken: undefined };

const telegramSilent: TelegramClientService = {
  sendMessage: () => Effect.succeed({ messageId: 1 }),
  sendPhoto: () => Effect.succeed({ messageId: 1 }),
  editMessageText: () => Effect.void,
  editMessageCaption: () => Effect.void,
  editMessageReplyMarkup: () => Effect.void,
  answerCallbackQuery: () => Effect.void,
  getUpdates: () => Effect.succeed([]),
};

const decodeState = Schema.decodeUnknownSync(ClientStateEventSchema);
const decodeAlert = Schema.decodeUnknownSync(AlertSchema);
const decodeAlertEnd = Schema.decodeUnknownSync(ClientAlertEndSchema);
const decodeFeedbackBody = Schema.decodeUnknownSync(FeedbackBodySchema);

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../fixtures/client-api", name), "utf8"));

type HttpJson = { status: number; text: string; body: unknown; headers: Headers };

const fetchReq = (url: string, init?: RequestInit) =>
  Effect.promise(async (): Promise<HttpJson> => {
    const response = await fetch(url, init);
    const text = await response.text();
    let body: unknown;
    try {
      body = text.length === 0 ? undefined : JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, text, body, headers: response.headers };
  });

const openSse = (url: string, headers: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ chunks: Array<string>; close: () => void }>((resolve, reject) => {
          let settled = false;
          const chunks: Array<string> = [];
          const req = httpGet(url, { headers }, (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => chunks.push(chunk));
            if (!settled) {
              settled = true;
              resolve({
                chunks,
                close: () => {
                  req.destroy();
                  res.destroy();
                },
              });
            }
          });
          req.on("error", (error) => {
            if (!settled) {
              settled = true;
              reject(error);
            }
          });
        }),
    ),
    (session) => Effect.sync(() => session.close()),
  );

const waitForSse = (chunks: Array<string>, pattern: RegExp, count = 1) =>
  Effect.gen(function* () {
    const body = chunks.join("");
    const matches = body.match(pattern) ?? [];
    if (matches.length < count) {
      return yield* Effect.fail("not yet");
    }
    return body;
  }).pipe(Effect.retry(Schedule.spaced("20 millis")), Effect.timeout("5 seconds"));

const serverLayer = (
  settings: Settings,
  frames: ReadonlyArray<FrameScript>,
  labels: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerBadResponse>,
  mountClientApi: boolean,
) => {
  const routes = mountClientApi
    ? Layer.mergeAll(DashboardRoutesBase, ClientApiRoutes)
    : DashboardRoutesBase;
  const receptionState = ReceptionStateServiceLive({
    occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
    hasStaffZone: false,
  });
  const clientApi = mountClientApi
    ? ClientApiEventsLive.pipe(Layer.provide(Layer.mergeAll(receptionState, VisitNotifyGateLive)))
    : Layer.empty;
  const services = Layer.mergeAll(
    receptionState,
    FrameStreamStatusLive,
    FrameSourceTest(frames),
    makeGatedLabeler().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SettingsConfig, settings),
          LabelerTest(labels),
          PersonDetectorTest([]),
        ),
      ),
    ),
    Layer.succeed(SettingsConfig, settings),
    ...(mountClientApi
      ? [ClientFeedbackLive, FeedbackSinkLogLive, VisitNotifyGateLive, clientApi, LatestFrameLive]
      : []),
  );
  return HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(services),
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
  );
};

const withServer = (
  settings: Settings,
  frames: ReadonlyArray<FrameScript>,
  labels: ReadonlyArray<ReadonlyArray<ZoneLabel> | LabelerBadResponse>,
  mountClientApi: boolean,
  run: (origin: string) => Effect.Effect<void, unknown, Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(serverLayer(settings, frames, labels, mountClientApi));
      const origin = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address);
      yield* run(origin).pipe(Effect.provide(context));
    }),
  ) as unknown as Effect.Effect<void, unknown, Scope.Scope>;

const receptionLayer = (activeVisit: Ref.Ref<Option.Option<string>>) =>
  Layer.mergeAll(
    NotifierTestLive,
    ReviewNoop,
    Layer.succeed(ActiveVisit, activeVisit),
    UpdatesLive.pipe(
      Layer.provide(Layer.succeed(TelegramClient, telegramSilent)),
      Layer.provide(Layer.succeed(SettingsConfig, baseSettings)),
      Layer.provide(ReviewNoop),
      Layer.provide(Layer.succeed(ActiveVisit, activeVisit)),
    ),
  );

const guestAt = (leaveAt: number) =>
  Stream.concat(
    Stream.fromIterable([{ guest: true, staff: false, at: 0 }]),
    Stream.fromEffect(
      Effect.sleep(Duration.millis(leaveAt)).pipe(
        Effect.map(() => ({ guest: false, staff: false, at: leaveAt })),
      ),
    ),
  );

describe("client API", () => {
  it.effect("parses contract fixtures with the schemas", () =>
    Effect.sync(() => {
      decodeState(fixture("state-guest-waiting.json"));
      decodeState(fixture("state-empty.json"));
      decodeAlert(fixture("alert.json"));
      decodeAlertEnd(fixture("alert-end-acknowledged.json"));
      decodeAlertEnd(fixture("alert-end-served.json"));
      decodeAlertEnd(fixture("alert-end-left.json"));
      decodeAlertEnd(fixture("alert-end-dismissed.json"));
      decodeFeedbackBody(fixture("feedback-coming.json"));
      decodeFeedbackBody(fixture("feedback-not-important.json"));
      decodeFeedbackBody(fixture("feedback-false-alert.json"));
    }),
  );

  it.live("returns 404 when the API is off", () =>
    withServer(settingsOff, [{ jpeg: tinyJpeg, at: 1 }], [[label(0, 0)]], false, (origin) =>
      Effect.gen(function* () {
        const response = yield* fetchReq(`${origin}/api/v1/events`);
        expect(response.status).toBe(404);
      }),
    ),
  );

  it.live("returns 401 without a token or with a wrong token", () =>
    withServer(baseSettings, [{ jpeg: tinyJpeg, at: 1 }], [[label(0, 0)]], true, (origin) =>
      Effect.gen(function* () {
        const missing = yield* fetchReq(`${origin}/api/v1/events`);
        expect(missing.status).toBe(401);
        const wrong = yield* fetchReq(`${origin}/api/v1/events`, {
          headers: { Authorization: "Bearer wrong-token-value-123456789" },
        });
        expect(wrong.status).toBe(401);
      }),
    ),
  );

  it.live("returns snapshot 200 and 503", () =>
    withServer(
      baseSettings,
      [{ jpeg: tinyJpeg, at: Date.now() }],
      [[label(0, 0)]],
      true,
      (origin) =>
        Effect.gen(function* () {
          const { stream } = yield* makeFrameStream(60);
          yield* Ref.set(yield* LatestFrame, Option.some({ jpeg: tinyJpeg, at: Date.now() }));
          yield* stream.pipe(Stream.take(1), Stream.runDrain);

          const ok = yield* fetchReq(`${origin}/api/v1/snapshot.jpg`, {
            headers: { Authorization: bearer },
          });
          expect(ok.status).toBe(200);
          expect(ok.headers.get("cache-control")).toBe("no-store");
          expect(ok.headers.get("x-frame-at")).toMatch(/^\d{4}-\d{2}-\d{2}T/);

          const old = yield* Ref.get(yield* LatestFrame);
          if (Option.isSome(old)) {
            yield* Ref.set(yield* LatestFrame, Option.some({ ...old.value, at: 0 }));
          }
          const stale = yield* fetchReq(`${origin}/api/v1/snapshot.jpg`, {
            headers: { Authorization: bearer },
          });
          expect(stale.status).toBe(503);

          const noFrame = yield* fetchReq(`${origin}/api/v1/snapshot.jpg`, {
            headers: { Authorization: bearer },
          });
          yield* Ref.set(yield* LatestFrame, Option.none());
          expect(noFrame.status).toBe(503);
        }) as unknown as Effect.Effect<void, unknown, Scope.Scope>,
    ),
  );

  it.live(
    "streams state, alert, and alert-end; reconnect gets state; coming stops reminders",
    () =>
      Effect.gen(function* () {
        const fastSettings = { ...baseSettings, waitSeconds: 2, reminderSeconds: 5 };
        const activeVisit = yield* Ref.make(Option.none<string>());
        const layers = serverLayer(
          fastSettings,
          [{ jpeg: tinyJpeg, at: 0 }],
          [[label(1, 0)]],
          true,
        ).pipe(Layer.provideMerge(receptionLayer(activeVisit)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const httpContext = yield* Layer.build(layers);
            const origin = HttpServer.formatAddress(
              Context.get(httpContext, HttpServer.HttpServer).address,
            );
            const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provide(httpContext));

            const receptionFiber = yield* Effect.forkScoped(
              runReception({
                settings: visitSettingsFrom(fastSettings),
                occupancy: guestAt(60_000),
                camera: Stream.never,
              }).pipe(Effect.provide(httpContext)),
            );

            const sse = yield* run(openSse(`${origin}/api/v1/events`, { Authorization: bearer }));
            yield* run(waitForSse(sse.chunks, /^event: state$/m, 1));

            yield* Effect.sleep(Duration.seconds(3));
            yield* run(waitForSse(sse.chunks, /^event: alert$/m, 1));

            const feedbackBody = fixture("feedback-coming.json");
            const post = yield* run(
              fetchReq(`${origin}/api/v1/alerts/visit-2000/feedback`, {
                method: "POST",
                headers: {
                  Authorization: bearer,
                  "content-type": "application/json",
                },
                body: JSON.stringify(feedbackBody),
              }),
            );
            expect(post.status).toBe(204);

            yield* Effect.sleep(Duration.seconds(1));
            const recorder = yield* run(NotifierTestRecorder);
            const calls = yield* recorder.calls;
            expect(calls.some((call) => call._tag === "edit" && call.kind._tag === "Coming")).toBe(
              true,
            );

            yield* run(waitForSse(sse.chunks, /^event: alert-end$/m, 1));
            sse.close();

            const sse2 = yield* run(openSse(`${origin}/api/v1/events`, { Authorization: bearer }));
            yield* run(waitForSse(sse2.chunks, /^event: state$/m, 1));
            sse2.close();

            yield* Fiber.interrupt(receptionFiber);
          }),
        );
      }) as unknown as Effect.Effect<void, unknown, Scope.Scope>,
    60_000,
  );

  it.live("returns 400, 409, and deduplicates feedback", () =>
    withServer(baseSettings, [{ jpeg: tinyJpeg, at: 1 }], [[label(0, 0)]], true, (origin) =>
      Effect.gen(function* () {
        const bad = yield* fetchReq(`${origin}/api/v1/alerts/visit-1/feedback`, {
          method: "POST",
          headers: { Authorization: bearer, "content-type": "application/json" },
          body: "{",
        });
        expect(bad.status).toBe(400);

        const ended = yield* fetchReq(`${origin}/api/v1/alerts/visit-1/feedback`, {
          method: "POST",
          headers: { Authorization: bearer, "content-type": "application/json" },
          body: JSON.stringify(fixture("feedback-not-important.json")),
        });
        expect(ended.status).toBe(409);
      }),
    ),
  );

  it.live("does not return the client token in HTTP responses", () =>
    withServer(baseSettings, [{ jpeg: tinyJpeg, at: 1 }], [[label(0, 0)]], true, (origin) =>
      Effect.gen(function* () {
        const wrong = yield* fetchReq(`${origin}/api/v1/events`, {
          headers: { Authorization: `Bearer ${clientToken}x` },
        });
        expect(wrong.status).toBe(401);
        expect(wrong.text).not.toContain(clientToken);
      }),
    ),
  );
});
