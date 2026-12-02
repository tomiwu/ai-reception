import { Effect, Layer, Option, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { SettingsConfig, usesLocalShadow } from "../config/Config.ts";
import { makeDahuaSnapshotSource } from "../frames/dahua/DahuaSnapshotSource.ts";
import { FrameStreamStatusLive } from "../frames/FrameStreamStatus.ts";
import { ImageOpsLive } from "../frames/ImageOps.ts";
import { LatestFrameLive } from "../frames/LatestFrame.ts";
import { GatedLabelerLive } from "../label/GatedLabeler.ts";
import { GeminiLabelerLive } from "../label/gemini/GeminiLabeler.ts";
import type { Labeler } from "../label/Labeler.ts";
import { LabelStoreLive } from "../label/LabelStore.ts";
import { type LlmUsage, LlmUsageLive } from "../label/LlmUsage.ts";
import { LocalClassifierNoop, makeLocalClassifier } from "../label/LocalClassifier.ts";
import { makeOnnxPersonDetector } from "../label/OnnxPersonDetector.ts";
import { ShadowStoreLive } from "../label/ShadowStore.ts";
import { NotifierLive } from "../notify/Notifier.ts";
import { ReviewLive } from "../notify/Review.ts";
import { makeTelegramClientLayer } from "../notify/TelegramClient.ts";
import { ActiveVisit, UpdatesLive } from "../notify/Updates.ts";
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
  const localClassifierLayer = Layer.unwrap(
    Effect.map(SettingsConfig, (settings) =>
      usesLocalShadow(settings.localMode) ? makeLocalClassifier() : LocalClassifierNoop,
    ),
  );
  return Layer.mergeAll(
    ImageOpsLive,
    LabelStoreLive,
    ShadowStoreLive,
    LatestFrameLive,
    FrameStreamStatusLive,
    ReceptionStateLive,
    frameSourceLayer,
    localClassifierLayer,
    GatedLabelerLive.pipe(
      Layer.provide(
        Layer.mergeAll(options.labelerLayer ?? GeminiLabelerLive, makeOnnxPersonDetector()),
      ),
    ),
    reviewLayer,
    NotifierLive.pipe(Layer.provide(Layer.mergeAll(frameSourceLayer, LatestFrameLive))),
    UpdatesLive.pipe(Layer.provide(reviewLayer)),
  ).pipe(Layer.provideMerge(shared));
};
