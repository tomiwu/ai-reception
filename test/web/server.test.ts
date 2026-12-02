import { createServer, get as httpGet } from "node:http";
import { describe, expect, it } from "@effect/vitest";
// Real time is needed for the HTTP server listen and for keep-alive ticks.
import { Effect, Fiber, Layer, Redacted, Ref, type Scope } from "effect";
import type { ServeError } from "effect/http/HttpServerError";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import { HttpStatus } from "../../src/frames/FrameSource.ts";
import {
  FrameStreamStatusLive,
  FrameStreamStatusService,
} from "../../src/frames/FrameStreamStatus.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { LabelerBadResponse, type ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { NodeHttpServer } from "@effect/platform-node";
import { DashboardRoutes } from "../../src/web/server.ts";
import { HttpRouter } from "effect/http";

const settings: Settings = {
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
};

const label = (persons: number, at: number): ZoneLabel => ({
  zone: "guest",
  persons,
  confidence: 0.9,
  model: "test",
  at,
});

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const thumb = new Uint8Array(32 * 32);
const testCrop: ZoneCrop = {
  zone: "guest",
  jpeg: tinyJpeg,
  thumbnail: thumb,
  width: 10,
  height: 10,
  at: 0,
};

type LabelScriptEntry = ReadonlyArray<ZoneLabel> | LabelerBadResponse;

type DashboardTestLayer = Layer.Layer<
  ReceptionStateService | FrameStreamStatusService | GatedLabeler,
  ServeError,
  never
>;

const fetchJson = (url: string) =>
  Effect.promise(async () => {
    const response = await fetch(url);
    const text = await response.text();
    const body = text.length === 0 ? undefined : (JSON.parse(text) as unknown);
    return { status: response.status, body };
  });

const serverDeps = (labelScript: ReadonlyArray<LabelScriptEntry>) =>
  Layer.mergeAll(
    ReceptionStateServiceLive({
      occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
      hasStaffZone: false,
    }),
    FrameStreamStatusLive,
    makeGatedLabeler().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SettingsConfig, settings),
          LabelerTest(labelScript),
          PersonDetectorTest([]),
        ),
      ),
    ),
    Layer.succeed(SettingsConfig, settings),
  );

const testHttpPort = 19_501;
const testOrigin = `http://127.0.0.1:${testHttpPort}`;

const serverTestLayer = (labelScript: ReadonlyArray<LabelScriptEntry>): DashboardTestLayer =>
  HttpRouter.serve(DashboardRoutes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(serverDeps(labelScript)),
    Layer.provide(NodeHttpServer.layer(createServer, { port: testHttpPort, host: "127.0.0.1" })),
  ) as DashboardTestLayer;

const readSseUntil = (url: string, states: number): Effect.Effect<{ body: string }, Error> =>
  Effect.promise(
    () =>
      new Promise((resolve, reject) => {
        const chunks: string[] = [];
        const req = httpGet(url, (res) => {
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            chunks.push(chunk);
            const body = chunks.join("");
            if ((body.match(/event: state/g) ?? []).length >= states) {
              req.destroy();
              res.destroy();
              resolve({ body });
            }
          });
          res.on("end", () => resolve({ body: chunks.join("") }));
          res.on("error", reject);
        });
        req.on("error", reject);
      }),
  );

const runDashboardTest = (
  layer: DashboardTestLayer,
  run: Effect.Effect<
    void,
    unknown,
    ReceptionStateService | FrameStreamStatusService | GatedLabeler
  >,
): Effect.Effect<void, unknown, Scope.Scope> =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Layer.launch(layer).pipe(Effect.provide(layer), Effect.forkScoped);
      yield* Effect.sleep("30 millis");
      yield* run.pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layer)),
  );

describe("dashboard HTTP server", () => {
  it.live(
    "returns health, state JSON, 404, and SSE state events",
    () =>
      runDashboardTest(
        serverTestLayer([[label(0, 0)]]),
        Effect.gen(function* () {
          const reception = yield* ReceptionStateService;
          const frameStatus = yield* FrameStreamStatusService;
          const health = (yield* fetchJson(`${testOrigin}/healthz`)).body;
          expect(health).toEqual({ status: "ok", camera: "ok", labeler: "ok" });

          yield* Ref.set(frameStatus.ref, {
            status: "failing",
            lastFrameAt: 5_000,
            lastError: new HttpStatus({ status: 503 }),
          });
          const healthFailingCamera = (yield* fetchJson(`${testOrigin}/healthz`)).body;
          expect(healthFailingCamera).toEqual({
            status: "ok",
            camera: "failing",
            labeler: "ok",
          });

          const state = (yield* fetchJson(`${testOrigin}/api/state`)).body;
          expect(state).toMatchObject({
            state: "EMPTY",
            since: null,
            waitSeconds: 0,
            guest: false,
            staff: false,
            lastFrameAt: 5_000,
            lastLabels: [],
            llmCallsLastHour: 0,
            recent: [],
          });

          const now = Date.now();
          yield* reception.observe([label(1, now)]);
          yield* reception.observe([label(1, now + 1)]);
          const waiting = (yield* fetchJson(`${testOrigin}/api/state`)).body;
          expect(waiting).toMatchObject({
            state: "GUEST_WAITING",
            guest: true,
            since: now,
          });
          expect((waiting as { waitSeconds: number }).waitSeconds).toBeLessThan(5);
          expect((waiting as { recent: unknown[] }).recent.length).toBeGreaterThan(0);

          const missing = yield* fetchJson(`${testOrigin}/not-found`);
          expect(missing.status).toBe(404);

          const sse = yield* readSseUntil(`${testOrigin}/events`, 1);
          expect(sse.body).toContain("event: state");
          expect(sse.body).toContain('"state"');
        }),
      ),
    10_000,
  );

  it.live(
    "SSE sends a second state event when occupancy changes",
    () =>
      runDashboardTest(
        serverTestLayer([[label(0, 0)]]),
        Effect.gen(function* () {
          const reception = yield* ReceptionStateService;
          const sseFiber = yield* readSseUntil(`${testOrigin}/events`, 2).pipe(Effect.forkChild);
          yield* Effect.sleep("100 millis");
          yield* reception.observe([label(1, Date.now())]);
          yield* reception.observe([label(1, Date.now() + 1)]);
          const sse = yield* Fiber.join(sseFiber);
          expect(sse.body).toContain("GUEST_WAITING");
        }),
      ),
    10_000,
  );

  it.live("reports a failing labeler on health", () =>
    runDashboardTest(
      serverTestLayer([new LabelerBadResponse({ reason: "bad" })]),
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        yield* labeler
          .label({ frameJpeg: tinyJpeg, crops: [testCrop] })
          .pipe(Effect.catch(() => Effect.void));
        const health = (yield* fetchJson(`${testOrigin}/healthz`)).body;
        expect(health).toEqual({ status: "ok", camera: "ok", labeler: "failing" });
      }),
    ),
  );
});
