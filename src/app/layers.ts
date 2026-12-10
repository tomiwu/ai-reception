import { Effect, Layer, Option, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { SettingsConfig, usesLocalShadow } from "../config/Config.ts";
import { LiveOperatorSettingsLive } from "../config/LiveOperatorSettings.ts";
import { DashboardLoginGuardLive } from "../web/settings/loginGuard.ts";
import { DashboardSessionsLive } from "../web/settings/sessions.ts";
import { makeDahuaSnapshotSource } from "../frames/dahua/DahuaSnapshotSource.ts";
import { FrameStreamStatusLive } from "../frames/FrameStreamStatus.ts";
import { ImageOpsLive } from "../frames/ImageOps.ts";
import { LatestFrameLive } from "../frames/LatestFrame.ts";
import { EvaluationRatingsStoreLive } from "../label/EvaluationRatingsStore.ts";
import { EvaluationReplayLive } from "../label/EvaluationReplay.ts";
import { EvaluationStoreLive } from "../label/EvaluationStore.ts";
import { makeFaceBlur } from "../label/FaceBlur.ts";
import { GatedLabelerLive } from "../label/GatedLabeler.ts";
import { Decision1LabelerLive } from "../label/gemini/Decision1Labeler.ts";
import { GeminiLabelerLive } from "../label/gemini/GeminiLabeler.ts";
import type { Labeler } from "../label/Labeler.ts";
import { LabelStoreLive } from "../label/LabelStore.ts";
import { LlmReplayBudgetLive } from "../label/LlmReplayBudget.ts";
import { type LlmUsage, LlmUsageLive } from "../label/LlmUsage.ts";
import { LocalClassifierNoop, makeLocalClassifier } from "../label/LocalClassifier.ts";
import { makeOnnxPersonDetector } from "../label/OnnxPersonDetector.ts";
import { makeOnnxYuNetFaceDetector } from "../label/OnnxYuNetFaceDetector.ts";
import { ShadowEvaluationLive } from "../label/ShadowEvaluation.ts";
import { ShadowStoreLive } from "../label/ShadowStore.ts";
import { NotifierLive } from "../notify/Notifier.ts";
import { ReviewLive } from "../notify/Review.ts";
import { makeTelegramClientLayer } from "../notify/TelegramClient.ts";
import { ActiveVisit, UpdatesLive } from "../notify/Updates.ts";
import { ClientApiEventsLive } from "../web/api/ClientApiEvents.ts";
import { ClientFeedbackLive } from "../web/api/ClientFeedback.ts";
import { FeedbackSinkLive, FeedbackSinkLogLive } from "../web/api/FeedbackSink.ts";
import { AlertFramesLive } from "./AlertFrames.ts";
import { AlertOutcomeServiceLive, AlertOutcomeServiceNoop } from "./AlertOutcomeService.ts";
import { AlertPhotoConfirmLive } from "./AlertPhotoConfirm.ts";
import { ReceptionStateServiceLive } from "./ReceptionStateService.ts";
import { VisitNotifyGateLive } from "./VisitNotifyGate.ts";
import { VisitStateStoreLive } from "./VisitStateStore.ts";

const ActiveVisitLive = Layer.effect(ActiveVisit, Ref.make(Option.none<string>()));

const ReceptionStateLive = Layer.unwrap(
  Effect.map(SettingsConfig, (settings) =>
    ReceptionStateServiceLive({
      occupancy: {
        occupiedFrames: settings.occupiedFrames ?? 2,
        emptyFrames: settings.emptyFrames ?? 2,
        minConfidence: settings.minConfidence ?? 0.5,
      },
      staff: { minConfidence: settings.minConfidence ?? 0.5 },
      hasStaffZone: settings.staffZone !== undefined,
    }),
  ),
);

export type ServiceLayerOptions = {
  readonly telegramApiBase?: string;
  readonly labelerLayer?: Layer.Layer<Labeler, never, LlmUsage | SettingsConfig>;
};

// Layers for the evaluation replay CLI. It needs settings from `ConfigLive`.
export const makeEvaluationReplayToolLayer = () => {
  const faceBlurStack = makeFaceBlur().pipe(
    Layer.provide(Layer.mergeAll(ImageOpsLive, makeOnnxYuNetFaceDetector())),
  );
  const personDetector = makeOnnxPersonDetector();
  return EvaluationReplayLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        LabelStoreLive,
        EvaluationRatingsStoreLive,
        ImageOpsLive,
        faceBlurStack,
        personDetector,
        LlmReplayBudgetLive,
      ),
    ),
  );
};

// All service Layers. They need only `SettingsConfig`.
export const makeServiceLayers = (options: ServiceLayerOptions = {}) => {
  const visitStateStoreLayer = VisitStateStoreLive;
  const shared = Layer.mergeAll(
    LlmUsageLive,
    ActiveVisitLive,
    visitStateStoreLayer,
    // The visit machine and the client API must share one visit state.
    VisitNotifyGateLive.pipe(Layer.provide(visitStateStoreLayer)),
    ReceptionStateLive,
    makeTelegramClientLayer(options.telegramApiBase).pipe(Layer.provide(FetchHttpClient.layer)),
  );
  const frameSourceLayer = makeDahuaSnapshotSource();
  const reviewLayer = ReviewLive.pipe(Layer.provide(Layer.mergeAll(ImageOpsLive, LabelStoreLive)));
  // With the label store off, feedback presses are only logged.
  const feedbackServices = Layer.unwrap(
    Effect.map(SettingsConfig, (settings) => {
      if (settings.labelStore === "off") {
        return Layer.mergeAll(AlertFramesLive, AlertOutcomeServiceNoop, FeedbackSinkLogLive);
      }
      const outcome = AlertOutcomeServiceLive.pipe(Layer.provideMerge(AlertFramesLive));
      return FeedbackSinkLive.pipe(
        Layer.provideMerge(outcome),
        Layer.provide(Layer.mergeAll(LabelStoreLive, EvaluationRatingsStoreLive)),
      );
    }),
  );
  const localClassifierLayer = Layer.unwrap(
    Effect.map(SettingsConfig, (settings) =>
      usesLocalShadow(settings.localMode) ? makeLocalClassifier() : LocalClassifierNoop,
    ),
  );
  const faceBlurStack = makeFaceBlur().pipe(
    Layer.provide(Layer.mergeAll(ImageOpsLive, makeOnnxYuNetFaceDetector())),
  );
  // One layer value for each shared model, so the model loads one time.
  // All label layers read the one live operator settings value.
  const personDetector = makeOnnxPersonDetector();
  const labelLayers = Layer.mergeAll(
    options.labelerLayer ?? GeminiLabelerLive,
    personDetector,
    faceBlurStack,
  ).pipe(Layer.provideMerge(LiveOperatorSettingsLive));
  const decision1Layer = Decision1LabelerLive.pipe(Layer.provide(labelLayers));
  const shadowEvaluationLayer = ShadowEvaluationLive.pipe(
    Layer.provide(Layer.mergeAll(EvaluationStoreLive, decision1Layer, labelLayers)),
  );
  const gatedLabelerLayer = GatedLabelerLive.pipe(
    Layer.provide(Layer.mergeAll(labelLayers, shadowEvaluationLayer)),
    Layer.provideMerge(localClassifierLayer),
  );
  const alertPhotoConfirmLayer = AlertPhotoConfirmLive.pipe(
    Layer.provide(Layer.mergeAll(labelLayers, ImageOpsLive, decision1Layer)),
  );
  const labelStoreLayer = LabelStoreLive;
  const ratingsStoreLayer = EvaluationRatingsStoreLive;
  const replaySupportLayer = Layer.mergeAll(
    ImageOpsLive,
    faceBlurStack,
    personDetector,
    labelStoreLayer,
    ratingsStoreLayer,
  );
  return Layer.mergeAll(
    ImageOpsLive,
    faceBlurStack,
    labelStoreLayer,
    ShadowStoreLive,
    LatestFrameLive,
    FrameStreamStatusLive,
    frameSourceLayer,
    gatedLabelerLayer,
    EvaluationStoreLive,
    ratingsStoreLayer,
    EvaluationReplayLive.pipe(Layer.provide(replaySupportLayer)),
    LiveOperatorSettingsLive,
    DashboardSessionsLive,
    DashboardLoginGuardLive,
    reviewLayer,
    NotifierLive.pipe(Layer.provide(Layer.mergeAll(frameSourceLayer, LatestFrameLive))),
    UpdatesLive.pipe(Layer.provide(reviewLayer)),
    ClientFeedbackLive,
    feedbackServices,
    ClientApiEventsLive,
    alertPhotoConfirmLayer,
  ).pipe(Layer.provideMerge(shared), Layer.provideMerge(LlmReplayBudgetLive));
};
