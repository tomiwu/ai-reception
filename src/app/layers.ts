import { Effect, Layer, Option, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { SettingsConfig } from "../config/Config.ts";
import { makeDahuaSnapshotSource } from "../frames/dahua/DahuaSnapshotSource.ts";
import { FrameStreamStatusLive } from "../frames/FrameStreamStatus.ts";
import { LatestFrameLive } from "../frames/LatestFrame.ts";
import { ImageOpsLive } from "../frames/ImageOps.ts";
import { GatedLabelerLive } from "../label/GatedLabeler.ts";
import { LabelStoreLive } from "../label/LabelStore.ts";
import { GeminiLabelerLive } from "../label/gemini/GeminiLabeler.ts";
import type { Labeler } from "../label/Labeler.ts";
import { makeOnnxPersonDetector } from "../label/OnnxPersonDetector.ts";
import { type LlmUsage, LlmUsageLive } from "../label/LlmUsage.ts";
import { NotifierLive } from "../notify/Notifier.ts";
import { ReviewLive } from "../notify/Review.ts";
import { makeTelegramClientLayer } from "../notify/TelegramClient.ts";
import { ActiveVisit, UpdatesLive } from "../notify/Updates.ts";
import { ClientApiEventsLive, ClientApiEventsNoop } from "../web/api/ClientApiEvents.ts";
import { ClientFeedbackLive } from "../web/api/ClientFeedback.ts";
import { FeedbackSink, FeedbackSinkLogLive } from "../web/api/FeedbackSink.ts";
import { VisitNotifyGateLive } from "./VisitNotifyGate.ts";
import { ReceptionStateServiceLive } from "./ReceptionStateService.ts";

const ActiveVisitLive = Layer.effect(ActiveVisit, Ref.make(Option.none<string>()));

const ReceptionStateLive = Layer.unwrap(
  Effect.map(SettingsConfig, (settings) =>
    ReceptionStateServiceLive({
      occupancy: {
        occupiedFrames: settings.occupiedFrames ?? 2,
        emptyFrames: settings.emptyFrames ?? 2,
        minConfidence: settings.minConfidence ?? 0.5,
      },
      hasStaffZone: settings.staffZone !== undefined,
    }),
  ),
);

export type ServiceLayerOptions = {
  readonly telegramApiBase?: string;
  readonly labelerLayer?: Layer.Layer<Labeler, never, LlmUsage | SettingsConfig>;
};

// All service Layers. They need only `SettingsConfig`.
export const makeServiceLayers = (options: ServiceLayerOptions = {}) => {
  const shared = Layer.mergeAll(
    LlmUsageLive,
    ActiveVisitLive,
    makeTelegramClientLayer(options.telegramApiBase).pipe(Layer.provide(FetchHttpClient.layer)),
  );
  const frameSourceLayer = makeDahuaSnapshotSource();
  const reviewLayer = ReviewLive.pipe(Layer.provide(Layer.mergeAll(ImageOpsLive, LabelStoreLive)));
  const clientApiStack = Layer.unwrap(
    Effect.map(SettingsConfig, (settings) =>
      settings.clientToken === undefined
        ? Layer.mergeAll(
            ClientFeedbackLive,
            Layer.succeed(FeedbackSink, { record: () => Effect.void }),
            ClientApiEventsNoop,
          )
        : Layer.mergeAll(
            ClientFeedbackLive,
            FeedbackSinkLogLive,
            VisitNotifyGateLive,
            ClientApiEventsLive,
          ),
    ),
  );
  return Layer.mergeAll(
    ImageOpsLive,
    LabelStoreLive,
    LatestFrameLive,
    FrameStreamStatusLive,
    ReceptionStateLive,
    frameSourceLayer,
    GatedLabelerLive.pipe(
      Layer.provide(
        Layer.mergeAll(options.labelerLayer ?? GeminiLabelerLive, makeOnnxPersonDetector()),
      ),
    ),
    reviewLayer,
    NotifierLive.pipe(Layer.provide(Layer.mergeAll(frameSourceLayer, LatestFrameLive))),
    UpdatesLive.pipe(Layer.provide(reviewLayer)),
    clientApiStack,
  ).pipe(Layer.provideMerge(shared));
};
