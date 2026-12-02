import { createServer } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer, Schema, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ReceptionStateService } from "../app/ReceptionStateService.ts";
import { SettingsConfig } from "../config/Config.ts";
import type { FrameStreamStatusService } from "../frames/FrameStreamStatus.ts";
import type { GatedLabeler } from "../label/GatedLabeler.ts";
import { ClientApiRoutes } from "./api/routes.ts";
import {
  buildDashboardState,
  buildHealthResponse,
  type DashboardState,
  DashboardStateSchema,
  HealthResponseSchema,
} from "./dashboardState.ts";

const healthJson = HttpServerResponse.schemaJson(HealthResponseSchema);
const stateJson = HttpServerResponse.schemaJson(DashboardStateSchema);
const encodeStateJson = Schema.encodeUnknownEffect(Schema.toCodecJson(DashboardStateSchema));
const textEncoder = new TextEncoder();
const keepAlive = textEncoder.encode(": keep-alive\n\n");

const stateEvent = (state: DashboardState) =>
  encodeStateJson(state).pipe(
    Effect.map((encoded) =>
      textEncoder.encode(`event: state\ndata: ${JSON.stringify(encoded)}\n\n`),
    ),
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
  const keepAlives = Stream.tick("15 seconds").pipe(
    Stream.drop(1),
    Stream.map(() => keepAlive),
  );
  return HttpServerResponse.stream(
    Stream.merge(stateEvents, keepAlives, { haltStrategy: "left" }),
    {
      contentType: "text/event-stream",
      headers: { "cache-control": "no-cache" },
    },
  );
});

export const DashboardRoutesBase = Layer.mergeAll(
  HttpRouter.add("GET", "/healthz", Effect.flatMap(buildHealthResponse, healthJson)),
  HttpRouter.add("GET", "/api/state", Effect.flatMap(buildDashboardState, stateJson)),
  HttpRouter.add("GET", "/events", eventsResponse),
);

export const runDashboardHttpServer = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const port = settings.httpPort ?? 8080;
  const http = NodeHttpServer.layer(createServer, { port, host: "0.0.0.0" });
  const base = HttpRouter.serve(DashboardRoutesBase).pipe(Layer.provide(http));
  if (settings.clientToken === undefined) {
    yield* Layer.launch(base);
    return;
  }
  const full = HttpRouter.serve(Layer.mergeAll(DashboardRoutesBase, ClientApiRoutes)).pipe(
    Layer.provide(http),
  );
  yield* Layer.launch(full);
});
