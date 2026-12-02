import { Clock, Effect, Layer, Option, Ref, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SettingsConfig } from "../../config/Config.ts";
import { LatestFrame } from "../../frames/LatestFrame.ts";
import { keepAlives, sseText } from "../sse.ts";
import { withClientApiAuth } from "./auth.ts";
import { ClientApiEvents, type SsePayload } from "./ClientApiEvents.ts";
import { ClientFeedback } from "./ClientFeedback.ts";
import { FeedbackSink } from "./FeedbackSink.ts";
import { FeedbackBodySchema } from "./schemas.ts";

const status = (code: number) => HttpServerResponse.empty({ status: code });

const sseChunk = ({ id, event, data }: SsePayload) =>
  sseText(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const eventsHandler = Effect.gen(function* () {
  const events = yield* ClientApiEvents;
  const stream = events.subscribe.pipe(
    Stream.map(sseChunk),
    Stream.merge(keepAlives, { haltStrategy: "left" }),
  );
  return HttpServerResponse.stream(stream, {
    contentType: "text/event-stream",
    headers: { "cache-control": "no-cache" },
  });
});

const snapshotHandler = Effect.gen(function* () {
  const settings = yield* SettingsConfig;
  const frame = yield* Ref.get(yield* LatestFrame);
  const now = yield* Clock.currentTimeMillis;
  const maxAgeMs = (settings.cameraStaleSeconds ?? 30) * 1_000;
  if (Option.isNone(frame) || now - frame.value.at > maxAgeMs) {
    return status(503);
  }
  return HttpServerResponse.uint8Array(frame.value.jpeg, {
    contentType: "image/jpeg",
    headers: {
      "cache-control": "no-store",
      "x-frame-at": new Date(frame.value.at).toISOString(),
    },
  });
});

const feedbackHandler = Effect.gen(function* () {
  const { alertId } = yield* HttpRouter.params;
  const body = yield* HttpServerRequest.schemaBodyJson(FeedbackBodySchema).pipe(Effect.option);
  if (alertId === undefined || Option.isNone(body)) {
    return status(400);
  }
  const { action, client } = body.value;
  const events = yield* ClientApiEvents;
  const result = yield* events.press(alertId, body.value);
  if (result === "closed") {
    return status(409);
  }
  if (result === "accepted") {
    const feedback = yield* ClientFeedback;
    const event = { visitId: alertId, by: client };
    yield* action === "coming" ? feedback.sendAcknowledge(event) : feedback.sendDismiss(event);
    const sink = yield* FeedbackSink;
    // The service clock, as for a Telegram press. The bar PC clock can be wrong.
    const at = yield* Clock.currentTimeMillis;
    yield* sink.record({ alertId, action, channel: "bar_app", by: client, at });
  }
  return status(204);
});

export const ClientApiRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/api/v1/events", withClientApiAuth(eventsHandler)),
  HttpRouter.add("GET", "/api/v1/snapshot.jpg", withClientApiAuth(snapshotHandler)),
  HttpRouter.add("POST", "/api/v1/alerts/:alertId/feedback", withClientApiAuth(feedbackHandler)),
);
