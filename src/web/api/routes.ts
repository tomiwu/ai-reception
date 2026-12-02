import { Clock, Effect, Layer, Option, Ref, Stream } from "effect";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { SettingsConfig } from "../../config/Config.ts";
import { LatestFrame } from "../../frames/LatestFrame.ts";
import { withClientApiAuth } from "./auth.ts";
import { ClientApiEvents } from "./ClientApiEvents.ts";
import { ClientFeedback } from "./ClientFeedback.ts";
import { FeedbackBodyRequestSchema } from "./schemas.ts";
import { FeedbackSink } from "./FeedbackSink.ts";
import { millisToIso } from "./isoTime.ts";

const textEncoder = new TextEncoder();
const keepAlive = textEncoder.encode(": keep-alive\n\n");

const sseChunk = (id: string, event: string, data: unknown) =>
  textEncoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const feedbackHandler = Effect.gen(function* () {
  const params = yield* HttpRouter.params;
  const alertId = params.alertId;
  if (alertId === undefined || alertId.length === 0) {
    return HttpServerResponse.empty({ status: 400 });
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsed = yield* HttpIncomingMessage.schemaBodyJson(FeedbackBodyRequestSchema)(request).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (parsed === undefined) {
    return HttpServerResponse.empty({ status: 400 });
  }

  const events = yield* ClientApiEvents;
  const feedback = yield* ClientFeedback;
  const sink = yield* FeedbackSink;
  const open = yield* events.isOpenAlert(alertId);
  if (!open) {
    return HttpServerResponse.empty({ status: 409 });
  }

  const pressKey = `${alertId}\0${parsed.action}\0${parsed.client}\0${parsed.at}`;
  const firstPress = yield* events.recordPress(pressKey);
  if (!firstPress) {
    return HttpServerResponse.empty({ status: 204 });
  }

  if (parsed.action === "coming") {
    yield* events.markAcknowledgedBy(alertId, parsed.client);
    yield* feedback.sendAcknowledge({ visitId: alertId, by: parsed.client });
  } else {
    const atMillis = Date.parse(parsed.at);
    const at = Number.isNaN(atMillis) ? yield* Clock.currentTimeMillis : atMillis;
    yield* feedback.sendDismiss({ visitId: alertId, by: parsed.client });
    yield* events.onDismiss(alertId, parsed.client, at);
  }
  yield* sink.record({
    alertId,
    action: parsed.action,
    client: parsed.client,
    at: parsed.at,
    source: "human_explicit",
    channel: "bar_app",
    by: parsed.client,
  });

  return HttpServerResponse.empty({ status: 204 });
});

const snapshotHandler = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const latest = yield* LatestFrame;
  const frame = yield* Ref.get(latest);
  if (Option.isNone(frame)) {
    return HttpServerResponse.empty({ status: 503 });
  }
  const now = yield* Clock.currentTimeMillis;
  const staleMs = (settings.cameraStaleSeconds ?? 30) * 1_000;
  if (now - frame.value.at > staleMs) {
    return HttpServerResponse.empty({ status: 503 });
  }
  return HttpServerResponse.uint8Array(frame.value.jpeg, {
    headers: {
      "cache-control": "no-store",
      "x-frame-at": millisToIso(frame.value.at),
      "content-type": "image/jpeg",
    },
  });
});

const eventsHandler = Effect.gen(function* () {
  const clientApi = yield* ClientApiEvents;
  const initial = yield* clientApi.buildStateEvent;
  const live = clientApi.events.pipe(
    Stream.map((event) => sseChunk(event.id, event.event, event.data)),
  );
  const keepAlives = Stream.tick("15 seconds").pipe(
    Stream.drop(1),
    Stream.map(() => keepAlive),
  );
  const stream = Stream.concat(
    Stream.make(sseChunk(initial.id, initial.event, initial.data)),
    live,
  ).pipe(Stream.merge(keepAlives, { haltStrategy: "left" }));
  return HttpServerResponse.stream(stream, {
    contentType: "text/event-stream",
    headers: { "cache-control": "no-cache" },
  });
});

export const ClientApiRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/api/v1/events", withClientApiAuth(eventsHandler)),
  HttpRouter.add("GET", "/api/v1/snapshot.jpg", withClientApiAuth(snapshotHandler)),
  HttpRouter.add("POST", "/api/v1/alerts/:alertId/feedback", withClientApiAuth(feedbackHandler), {
    redactedParams: ["alertId"],
  }),
);
