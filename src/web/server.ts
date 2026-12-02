import { createServer } from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import { type Clock, Effect, Layer, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ReceptionStateService } from "../app/ReceptionStateService.ts";
import { SettingsConfig } from "../config/Config.ts";
import type { FrameStreamStatusService } from "../frames/FrameStreamStatus.ts";
import type { GatedLabeler } from "../label/GatedLabeler.ts";
import {
  buildDashboardState,
  buildHealthResponse,
  DashboardStateSchema,
  HealthResponseSchema,
} from "./dashboardState.ts";

const healthJson = HttpServerResponse.schemaJson(HealthResponseSchema);
const stateJson = HttpServerResponse.schemaJson(DashboardStateSchema);

const encodeStateEvent = (state: unknown): Effect.Effect<Uint8Array> =>
  Effect.map(
    Effect.sync(() => JSON.stringify(state)),
    (json) => new TextEncoder().encode(`event: state\ndata: ${json}\n\n`),
  );

const keepAliveChunk = (): Uint8Array => new TextEncoder().encode(": keep-alive\n\n");

const eventsResponse = Effect.gen(function* () {
  const reception = yield* ReceptionStateService;
  const initial = yield* buildDashboardState;
  const context = yield* Effect.context<
    ReceptionStateService | FrameStreamStatusService | GatedLabeler | Clock.Clock
  >();
  const withContext = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(context));
  const changes = reception.changes.pipe(
    Stream.mapEffect(() => withContext(buildDashboardState), { concurrency: 1 }),
  );
  const stateEvents = Stream.concat(Stream.make(initial), changes).pipe(
    Stream.mapEffect((state) => withContext(encodeStateEvent(state))),
  );
  const keepAlive = Stream.tick("15 seconds").pipe(
    Stream.drop(1),
    Stream.map(() => keepAliveChunk()),
  );
  return HttpServerResponse.stream(Stream.merge(stateEvents, keepAlive, { haltStrategy: "left" }), {
    contentType: "text/event-stream",
    headers: { "cache-control": "no-cache", connection: "keep-alive" },
  });
});

export const DashboardRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/healthz",
    Effect.gen(function* () {
      const body = yield* buildHealthResponse;
      return yield* healthJson(body);
    }),
  ),
  HttpRouter.add(
    "GET",
    "/api/state",
    Effect.gen(function* () {
      const body = yield* buildDashboardState;
      return yield* stateJson(body);
    }),
  ),
  HttpRouter.add("GET", "/events", eventsResponse),
);

// Uses Effect HttpRouter and NodeHttpServer.layer from effect 4.1.7.
export const dashboardServerLayer = (port: number) =>
  HttpRouter.serve(DashboardRoutes).pipe(
    Layer.provide(NodeHttpServer.layer(createServer, { port, host: "0.0.0.0" })),
  );

export const dashboardServerTestLayer = HttpRouter.serve(DashboardRoutes, {
  disableLogger: true,
  disableListenLog: true,
}).pipe(Layer.provide(NodeHttpServer.layerTest));

export const runDashboardHttpServer = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  yield* Layer.launch(dashboardServerLayer(settings.httpPort ?? 8080));
});
