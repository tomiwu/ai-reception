import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  Context,
  Effect,
  Fiber,
  Layer,
  Redacted,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import {
  ReceptionStateService,
  ReceptionStateServiceLive,
} from "../../src/app/ReceptionStateService.ts";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import { type FrameSource, HttpStatus } from "../../src/frames/FrameSource.ts";
import { type FrameScript, FrameSourceTest } from "../../src/frames/FrameSourceTest.ts";
import {
  FrameStreamStatusLive,
  FrameStreamStatusService,
} from "../../src/frames/FrameStreamStatus.ts";
import { makeFrameStream } from "../../src/frames/frameStream.ts";
import type { ZoneCrop } from "../../src/frames/ImageOps.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { GatedLabeler, makeGatedLabeler } from "../../src/label/GatedLabeler.ts";
import { LocalClassifierNoop } from "../../src/label/LocalClassifier.ts";
import { LabelerBadResponse, type ZoneLabel } from "../../src/label/Labeler.ts";
import { LabelerTest } from "../../src/label/LabelerTest.ts";
import { PersonDetectorTest } from "../../src/label/PersonDetectorTest.ts";
import { LlmUsageLive } from "../../src/label/LlmUsage.ts";
import { shadowEvaluationNoop } from "../label/evaluationTestLayers.ts";
import { asTestStack } from "../label/gatedLabelerTestLayer.ts";
import { DashboardStateSchema } from "../../src/web/dashboardState.ts";
import { DashboardRoutes } from "../../src/web/server.ts";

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
const testCrop: ZoneCrop = {
  zone: "guest",
  jpeg: tinyJpeg,
  thumbnail: new Uint8Array(32 * 32),
  width: 10,
  height: 10,
  at: 0,
};

type LabelScriptEntry = ReadonlyArray<ZoneLabel> | LabelerBadResponse;

const decodeState = Schema.decodeUnknownSync(DashboardStateSchema);

const fetchText = (url: string) =>
  Effect.promise(async () => {
    const response = await fetch(url);
    const text = await response.text();
    return {
      status: response.status,
      text,
      contentType: response.headers.get("content-type"),
    };
  });

const fetchJson = (url: string) =>
  Effect.promise(async () => {
    const response = await fetch(url);
    const text = await response.text();
    const body = text.length === 0 ? undefined : (JSON.parse(text) as unknown);
    return {
      status: response.status,
      body,
      text,
      contentType: response.headers.get("content-type"),
    };
  });

const serverLayer = (
  frames: ReadonlyArray<FrameScript>,
  labels: ReadonlyArray<LabelScriptEntry>,
  dataDir?: string,
) => {
  const serviceSettings = dataDir === undefined ? settings : { ...settings, dataDir };
  return asTestStack(
    HttpRouter.serve(DashboardRoutes, { disableLogger: true, disableListenLog: true }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(SettingsConfig, serviceSettings),
          ReceptionStateServiceLive({
            occupancy: { occupiedFrames: 1, emptyFrames: 1, minConfidence: 0.5 },
            staff: {
              minConfidence: 0.5,
            },
            hasStaffZone: false,
          }),
          FrameStreamStatusLive,
          FrameSourceTest(frames),
          Layer.provideMerge(
            makeGatedLabeler().pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SettingsConfig, serviceSettings),
                  LlmUsageLive,
                  shadowEvaluationNoop,
                ),
              ),
            ),
            Layer.mergeAll(
              LabelerTest(labels),
              PersonDetectorTest([]),
              LocalClassifierNoop,
              FaceBlurNoop,
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    ),
  );
};

const withServer = (
  frames: ReadonlyArray<FrameScript>,
  labels: ReadonlyArray<LabelScriptEntry>,
  run: (
    origin: string,
  ) => Effect.Effect<
    void,
    unknown,
    ReceptionStateService | FrameStreamStatusService | GatedLabeler | FrameSource | Scope.Scope
  >,
  dataDir?: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(serverLayer(frames, labels, dataDir));
      const origin = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address);
      yield* run(origin).pipe(Effect.provide(context));
    }),
  );

type SseSession = {
  readonly chunks: Array<string>;
  readonly contentType: string | undefined;
  readonly close: () => void;
};

const openSse = (url: string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<SseSession>((resolve, reject) => {
          let settled = false;
          const chunks: Array<string> = [];
          const req = httpGet(url, (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              chunks.push(chunk);
            });
            if (settled) {
              return;
            }
            settled = true;
            const header = res.headers["content-type"];
            resolve({
              chunks,
              contentType: Array.isArray(header) ? header[0] : header,
              close: () => {
                req.destroy();
                res.destroy();
              },
            });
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

const waitForEvents = (chunks: Array<string>, count: number) =>
  Effect.gen(function* () {
    const body = chunks.join("");
    if ((body.match(/event: state/g) ?? []).length < count) {
      return yield* Effect.fail("not yet");
    }
    return body;
  }).pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("3 seconds"));

const waitUntil = (ready: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    if (!(yield* ready)) {
      return yield* Effect.fail("not yet");
    }
  }).pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("2 seconds"));

const expectedDashboardSectionIds = [
  "state-tile",
  "wait-time",
  "recent-events",
  "camera-status",
  "zone-labels",
  "connection-status",
] as const;

describe("dashboard HTTP server", () => {
  it.live("GET / returns the dashboard HTML with no external URLs", () =>
    withServer([{ jpeg: tinyJpeg, at: 0 }], [[label(0, 0)]], (origin) =>
      Effect.gen(function* () {
        const page = yield* fetchText(`${origin}/`);
        expect(page.status).toBe(200);
        expect(page.contentType).toContain("text/html");
        expect(page.text).toContain("<title>Reception</title>");
        for (const id of expectedDashboardSectionIds) {
          expect(page.text).toContain(`id="${id}"`);
        }
        expect(page.text).not.toMatch(/\bhttps?:\/\//i);
      }),
    ),
  );

  it.live(
    "returns health, state JSON, 404, and SSE state events",
    () =>
      withServer([{ jpeg: tinyJpeg, at: 5_000 }], [[label(0, 0)]], (origin) =>
        Effect.gen(function* () {
          const reception = yield* ReceptionStateService;
          const { stream } = yield* makeFrameStream(60);
          yield* stream.pipe(Stream.take(1), Stream.runDrain);

          const health = yield* fetchJson(`${origin}/healthz`);
          expect(health.status).toBe(200);
          expect(health.contentType).toContain("application/json");
          expect(health.body).toEqual({ status: "ok", camera: "ok", labeler: "ok" });

          const state = yield* fetchJson(`${origin}/api/state`);
          expect(state.status).toBe(200);
          expect(state.contentType).toContain("application/json");
          expect(state.text).not.toContain("reused");
          expect(decodeState(state.body)).toEqual({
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

          const missing = yield* fetchJson(`${origin}/not-found`);
          expect(missing.status).toBe(404);

          const sse = yield* openSse(`${origin}/events`);
          expect(sse.contentType).toContain("text/event-stream");
          const first = yield* waitForEvents(sse.chunks, 1);
          expect(first).toContain('"state":"EMPTY"');
          expect(first).toContain('"lastFrameAt":5000');

          const now = Date.now();
          const rich = { ...label(1, now), reused: false, source: "llm" as const };
          yield* reception.observe([rich]);
          yield* reception.observe([{ ...rich, at: now + 1 }]);
          const live = yield* waitForEvents(sse.chunks, 2);
          expect(live).not.toContain("reused");
          expect(live).not.toContain("source");
          expect(live).toContain("GUEST_WAITING");

          const waiting = yield* fetchJson(`${origin}/api/state`);
          expect(waiting.text).not.toContain("reused");
          const decoded = decodeState(waiting.body);
          expect(decoded.state).toBe("GUEST_WAITING");
          expect(decoded.guest).toBe(true);
          expect(decoded.since).toBeGreaterThanOrEqual(now);
          expect(decoded.waitSeconds).toBeLessThan(5);
          expect(decoded.recent.length).toBeGreaterThan(0);
          expect(decoded.lastLabels[0]).toMatchObject({
            zone: "guest",
            persons: 1,
            confidence: 0.9,
            model: "test",
          });

          sse.close();
          const afterClose = yield* fetchJson(`${origin}/healthz`);
          expect(afterClose.status).toBe(200);
        }),
      ),
    10_000,
  );

  it.live(
    "reports a failing camera from the frame source",
    () =>
      withServer(
        [new HttpStatus({ status: 503 }), new HttpStatus({ status: 503 })],
        [[label(0, 0)]],
        (origin) =>
          Effect.gen(function* () {
            const frameStatus = yield* FrameStreamStatusService;
            const { stream } = yield* makeFrameStream(60);
            const fiber = yield* Stream.runDrain(stream).pipe(Effect.forkScoped);
            yield* waitUntil(
              Effect.map(
                frameStatus.snapshot,
                (snap) => snap.status === "failing" && snap.lastFrameAt === undefined,
              ),
            );
            yield* Fiber.interrupt(fiber);
            const health = yield* fetchJson(`${origin}/healthz`);
            expect(health.body).toEqual({ status: "ok", camera: "failing", labeler: "ok" });
            const state = yield* fetchJson(`${origin}/api/state`);
            expect(decodeState(state.body).lastFrameAt).toBeNull();
          }),
      ),
    10_000,
  );

  it.live("GET /api/model-report returns the current day shadow JSON", () =>
    Effect.gen(function* () {
      const dataDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "model-report-api-")));
      const day = utcDayKey(Date.now());
      const line = {
        frameId: "1",
        at: Date.now(),
        receptionState: "GUEST_WAITING",
        llm: [{ zone: "guest", persons: 1, confidence: 0.9, model: "llm", reused: false }],
        local: [{ zone: "guest", persons: 1, confidence: 0.8, model: "local" }],
        agree: { guest: true },
        periodicSample: false,
        personFilterSkip: false,
      };
      yield* Effect.promise(async () => {
        await mkdir(join(dataDir, day), { recursive: true });
        await writeFile(join(dataDir, day, "shadow.jsonl"), `${JSON.stringify(line)}\n`);
      });
      yield* withServer(
        [{ jpeg: tinyJpeg, at: 0 }],
        [[label(0, 0)]],
        (origin) =>
          Effect.gen(function* () {
            const report = yield* fetchJson(`${origin}/api/model-report`);
            expect(report.status).toBe(200);
            expect(report.contentType).toContain("application/json");
            expect(report.text).toContain('"frames":1');
            expect(report.text.indexOf("GUEST_WAITING")).toBeLessThan(report.text.indexOf("EMPTY"));
            expect(report.text).toContain('"matrix"');
            expect(report.text).not.toContain("example-gemini-key");
            expect(report.text).not.toContain("example-password");
            expect(report.text).not.toContain("123456:example-token");
          }),
        dataDir,
      );
    }),
  );

  it.live("reports a failing labeler and the LLM call count", () =>
    withServer([{ jpeg: tinyJpeg, at: 1 }], [new LabelerBadResponse({ reason: "bad" })], (origin) =>
      Effect.gen(function* () {
        const labeler = yield* GatedLabeler;
        yield* labeler
          .label({ frameJpeg: tinyJpeg, crops: [testCrop] })
          .pipe(Effect.catch(() => Effect.void));
        const health = yield* fetchJson(`${origin}/healthz`);
        expect(health.body).toEqual({ status: "ok", camera: "ok", labeler: "failing" });
        expect(decodeState((yield* fetchJson(`${origin}/api/state`)).body).llmCallsLastHour).toBe(
          1,
        );
      }),
    ),
  );
});
