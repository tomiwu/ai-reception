import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Redacted, type Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { type Settings, SettingsConfig } from "../../src/config/Config.ts";
import type { EvaluationRecord } from "../../src/core/evaluationRecord.ts";
import { utcDayKey } from "../../src/core/utcDay.ts";
import { EvaluationRatingsStoreLive } from "../../src/label/EvaluationRatingsStore.ts";
import { EvaluationReplayNoop } from "../../src/label/EvaluationReplay.ts";
import { FaceBlurNoop } from "../../src/label/FaceBlur.ts";
import { makeLabelStore } from "../../src/label/LabelStore.ts";
import { EvaluationRoutes } from "../../src/web/evaluationApi.ts";
import { evaluationPageHtml } from "../../src/web/evaluationPage.ts";

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const baseSettings = (dataDir: string): Settings => ({
  dahuaUrl: new URL("http://192.0.2.10/"),
  dahuaUser: "service",
  dahuaPassword: Redacted.make("example-password"),
  telegramBotToken: Redacted.make("123456:example-token"),
  telegramChatIds: [111111111],
  guestZone: { _tag: "Rect", x: 0.35, y: 0.55, w: 0.45, h: 0.45 },
  staffZone: { _tag: "Rect", x: 0.05, y: 0.15, w: 0.35, h: 0.45 },
  geminiApiKey: Redacted.make("example-gemini-key"),
  dataDir,
  httpPort: 8080,
  labelStore: "all",
});

const sampleRecord = (at: number, guestPersons: number): EvaluationRecord => ({
  frameId: String(at),
  at,
  trigger: "alert_candidate",
  liveEvaluator: "flash_lite",
  yolox: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "yolox-s-onnx",
    guestCount: guestPersons,
    staffCount: 0,
    alertCandidate: true,
  },
  flashLite: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "gemini-3.5-flash-lite",
    promptVersionId: "p1",
    zones: [
      { zone: "guest", persons: guestPersons, confidence: 0.9 },
      { zone: "staff", persons: 0, confidence: 0.9 },
    ],
  },
  decision1: {
    status: "ok",
    latencyMs: 1,
    costUsdEstimate: 0,
    modelId: "gemini-decision-1",
    questionListVersionId: "q1",
    answers: [
      { questionId: "waiting_guest", noul: guestPersons >= 1 ? 0.9 : 0.1, confidence: 0.9 },
      { questionId: "staff_present", noul: 0.1, confidence: 0.9 },
    ],
  },
});

const seedStores = async (dir: string, records: ReadonlyArray<EvaluationRecord>) => {
  for (const record of records) {
    const day = join(dir, utcDayKey(record.at));
    await mkdir(day, { recursive: true });
    await appendFile(join(day, "evaluation.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
    const frameDir = join(day, "frames");
    await mkdir(frameDir, { recursive: true });
    await writeFile(join(frameDir, `${record.frameId}.jpg`), tinyJpeg);
    const line = {
      frameId: record.frameId,
      at: record.at,
      frame: `frames/${record.frameId}.jpg`,
      crops: { guest: `crops/${record.frameId}-guest.jpg` },
      labels: [
        { zone: "guest", persons: 1, confidence: 0.9, model: "t", reused: false, at: record.at },
      ],
      gate: { reason: "changed" },
      zones: { guest: { _tag: "Rect", x: 0.3, y: 0.5, w: 0.4, h: 0.4 } },
    };
    await appendFile(join(day, "labels.jsonl"), `${JSON.stringify(line)}\n`, "utf8");
  }
};

const evaluationRoutes = Layer.mergeAll(
  EvaluationRoutes,
  HttpRouter.add("GET", "/evaluation", HttpServerResponse.html(evaluationPageHtml)),
);

const serverLayer = (dataDir: string) => {
  const settingsLayer = Layer.succeed(SettingsConfig, baseSettings(dataDir));
  const services = Layer.mergeAll(
    makeLabelStore(),
    EvaluationRatingsStoreLive,
    EvaluationReplayNoop,
    FaceBlurNoop,
  ).pipe(Layer.provide(settingsLayer));
  return HttpRouter.serve(evaluationRoutes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(Layer.mergeAll(settingsLayer, services)),
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
  );
};

const withServer = (
  dataDir: string,
  run: (origin: string) => Effect.Effect<void, unknown, Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(serverLayer(dataDir));
      const origin = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address);
      yield* run(origin).pipe(Effect.provide(context));
    }),
  );

describe("evaluation API", () => {
  it.live("lists disagreements first, filters, rates frames, and serves photos", () =>
    Effect.promise(async () => {
      const dir = await mkdtemp(join(tmpdir(), "eval-api-"));
      const agreeAt = Date.parse("2026-01-10T12:00:00.000Z");
      const disagreeAt = Date.parse("2026-01-10T13:00:00.000Z");
      const disagree: EvaluationRecord = {
        ...sampleRecord(disagreeAt, 1),
        flashLite: {
          status: "ok",
          latencyMs: 1,
          costUsdEstimate: 0,
          modelId: "gemini-3.5-flash-lite",
          promptVersionId: "p1",
          zones: [
            { zone: "guest", persons: 0, confidence: 0.9 },
            { zone: "staff", persons: 0, confidence: 0.9 },
          ],
        },
      };
      await seedStores(dir, [sampleRecord(agreeAt, 1), disagree]);

      await Effect.runPromise(
        withServer(dir, (origin) =>
          Effect.gen(function* () {
            const list = yield* Effect.promise(async () => {
              const response = await fetch(`${origin}/api/evaluation/frames`);
              return response.json() as Promise<Array<{ frameId: string; disagreement: boolean }>>;
            });
            expect(list[0]?.frameId).toBe(String(disagreeAt));

            yield* Effect.promise(() =>
              fetch(
                `${origin}/api/evaluation/frames/${encodeURIComponent(String(agreeAt))}/rating`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ truth: { waitingGuest: true, staffPresent: false } }),
                },
              ),
            );
            const rated = yield* Effect.promise(async () => {
              const response = await fetch(`${origin}/api/evaluation/frames?rated=1`);
              return response.json() as Promise<Array<{ frameId: string }>>;
            });
            expect(rated.map((row) => row.frameId)).toEqual([String(agreeAt)]);

            const photo = yield* Effect.promise(() =>
              fetch(
                `${origin}/api/evaluation/frames/${encodeURIComponent(String(agreeAt))}/photo.jpg`,
              ),
            );
            expect(photo.status).toBe(200);

            const scoreboard = yield* Effect.promise(async () => {
              const response = await fetch(`${origin}/api/evaluation/scoreboard`);
              return response.json() as Promise<{ windows: Array<{ empty: boolean }> }>;
            });
            expect(scoreboard.windows).toHaveLength(3);
            expect(scoreboard.windows[2]?.empty).toBe(false);
          }),
        ),
      );
    }),
  );

  it.live("stores manual per-evaluator marks with human truth", () =>
    Effect.promise(async () => {
      const dir = await mkdtemp(join(tmpdir(), "eval-marks-"));
      const at = Date.parse("2026-01-11T12:00:00.000Z");
      await seedStores(dir, [sampleRecord(at, 1)]);

      await Effect.runPromise(
        withServer(dir, (origin) =>
          Effect.gen(function* () {
            const posted = yield* Effect.promise(async () => {
              const response = await fetch(
                `${origin}/api/evaluation/frames/${encodeURIComponent(String(at))}/rating`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    truth: { waitingGuest: true, staffPresent: false },
                    evaluators: {
                      yolox: { correct: false },
                      flash_lite: { correct: true },
                      decision1: { correct: true },
                    },
                  }),
                },
              );
              return response.json() as Promise<{
                rating: { evaluators: Record<string, { correct: boolean }> };
              }>;
            });
            expect(posted.rating.evaluators.yolox).toEqual({ correct: false });
            expect(posted.rating.evaluators.flash_lite).toEqual({ correct: true });

            const list = yield* Effect.promise(async () => {
              const response = await fetch(`${origin}/api/evaluation/frames?rated=1`);
              return response.json() as Promise<
                Array<{
                  frameId: string;
                  rating: { evaluators: Record<string, { correct: boolean }> };
                }>
              >;
            });
            expect(list[0]?.rating.evaluators.yolox).toEqual({ correct: false });
          }),
        ),
      );
    }),
  );

  it.live("GET /evaluation returns the evaluation page HTML", () =>
    Effect.promise(async () => {
      const dir = await mkdtemp(join(tmpdir(), "eval-page-"));
      await Effect.runPromise(
        withServer(dir, (origin) =>
          Effect.gen(function* () {
            const page = yield* Effect.promise(async () => {
              const response = await fetch(`${origin}/evaluation`);
              return { status: response.status, text: await response.text() };
            });
            expect(page.status).toBe(200);
            expect(page.text).toContain("<title>Evaluation</title>");
            expect(page.text).toContain("scoreboard");
            expect(page.text).toContain("Replay live Flash-Lite prompt");
            expect(page.text).toContain("Replay live Decision 1 questions");
            expect(page.text).toContain("Replay draft questions");
            expect(page.text).toContain("data-eval-mark");
          }),
        ),
      );
    }),
  );
});
