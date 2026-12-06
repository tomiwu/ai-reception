import { createServer } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer, Schema, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ReceptionStateService } from "../app/ReceptionStateService.ts";
import { SettingsConfig } from "../config/Config.ts";
import type { FrameStreamStatusService } from "../frames/FrameStreamStatus.ts";
import type { GatedLabeler } from "../label/GatedLabeler.ts";
import { modelReportFromSettings } from "../tools/modelReport.ts";
import { ClientApiRoutes } from "./api/routes.ts";
import { keepAlives, sseText } from "./sse.ts";
import {
  buildDashboardState,
  buildHealthResponse,
  type DashboardState,
  DashboardStateSchema,
  HealthResponseSchema,
} from "./dashboardState.ts";
import { ModelReportSchema } from "../core/shadowReport.ts";
import { dashboardPageHtml } from "./dashboardPage.ts";
import { evaluationPageHtml } from "./evaluationPage.ts";
import { EvaluationRoutes } from "./evaluationApi.ts";
import { OperatorSettingsRoutes } from "./settings/routes.ts";

const healthJson = HttpServerResponse.schemaJson(HealthResponseSchema);
const stateJson = HttpServerResponse.schemaJson(DashboardStateSchema);
const modelReportJson = HttpServerResponse.schemaJson(ModelReportSchema);
const encodeStateJson = Schema.encodeUnknownEffect(Schema.toCodecJson(DashboardStateSchema));

const stateEvent = (state: DashboardState) =>
  encodeStateJson(state).pipe(
    Effect.map((encoded) => sseText(`event: state\ndata: ${JSON.stringify(encoded)}\n\n`)),
  );

// Subscribe first so a change during the snapshot is not lost.
const eventsResponse = Effect.gen(function* () {
  const context = yield* Effect.context<
    ReceptionStateService | FrameStreamStatusService | GatedLabeler
  >();
  const stateEvents = Stream.unwrap(
    Effect.gen(function* () {
      const reception = yield* ReceptionStateService;
      const pull = yield* Stream.toPull(reception.changes);
      const initial = yield* buildDashboardState;
      const changes = Stream.fromPull(Effect.succeed(pull)).pipe(
        Stream.mapEffect(() => buildDashboardState, { concurrency: 1 }),
      );
      return Stream.concat(Stream.make(initial), changes);
    }),
  ).pipe(Stream.mapEffect(stateEvent, { concurrency: 1 }), Stream.provideContext(context));
  return HttpServerResponse.stream(
    Stream.merge(stateEvents, keepAlives, { haltStrategy: "left" }),
    {
      contentType: "text/event-stream",
      headers: { "cache-control": "no-cache" },
    },
  );
});

const dashboardHtml = HttpServerResponse.html(dashboardPageHtml);
const evaluationHtml = HttpServerResponse.html(evaluationPageHtml);

export const DashboardRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/", dashboardHtml),
  HttpRouter.add("GET", "/evaluation", evaluationHtml),
  HttpRouter.add("GET", "/healthz", Effect.flatMap(buildHealthResponse, healthJson)),
  HttpRouter.add("GET", "/api/state", Effect.flatMap(buildDashboardState, stateJson)),
  HttpRouter.add(
    "GET",
    "/api/model-report",
    modelReportFromSettings.pipe(
      Effect.catchTag("ShadowStoreWriteError", () =>
        Effect.succeed({
          frames: 0,
          guestWaitingOccupiedRecall: 0,
          states: [],
        }),
      ),
      Effect.flatMap(modelReportJson),
    ),
  ),
  HttpRouter.add("GET", "/events", eventsResponse),
);

// The client API paths give 404 when `AI_RECEPTION_CLIENT_TOKEN` is not set.
export const AllRoutes = Layer.mergeAll(
  DashboardRoutes,
  EvaluationRoutes,
  ClientApiRoutes,
  OperatorSettingsRoutes,
);

export const dashboardServerLayer = (port: number) =>
  HttpRouter.serve(AllRoutes).pipe(
    Layer.provide(NodeHttpServer.layer(createServer, { port, host: "0.0.0.0" })),
  );

export const runDashboardHttpServer = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  yield* Layer.launch(dashboardServerLayer(settings.httpPort ?? 8080));
});
