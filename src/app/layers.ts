import { Effect, Layer, Option, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { SettingsConfig } from "../config/Config.js";
import type { FrameSource } from "../frames/FrameSource.js";
import { makeDahuaSnapshotSource } from "../frames/dahua/DahuaSnapshotSource.js";
import { ImageOpsLive } from "../frames/ImageOps.js";
import { GatedLabelerLive } from "../label/GatedLabeler.js";
import { GeminiLabelerLive } from "../label/gemini/GeminiLabeler.js";
import type { Labeler } from "../label/Labeler.js";
import { LlmUsageLive } from "../label/LlmUsage.js";
import { NotifierLive } from "../notify/Notifier.js";
import { makeTelegramClientLayer } from "../notify/TelegramClient.js";
import { ActiveVisit, UpdatesLive } from "../notify/Updates.js";
import { type ReceptionStateService, ReceptionStateServiceLive } from "./ReceptionStateService.js";

export const ActiveVisitLive: Layer.Layer<ActiveVisit> = Layer.effect(
  ActiveVisit,
  Ref.make(Option.none<string>()),
);

const receptionStateLayer: Layer.Layer<ReceptionStateService, never, SettingsConfig> = Layer.unwrap(
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    return ReceptionStateServiceLive({
      occupancy: {
        occupiedFrames: settings.occupiedFrames ?? 2,
        emptyFrames: settings.emptyFrames ?? 2,
        minConfidence: settings.minConfidence ?? 0.5,
      },
      hasStaffZone: settings.staffZone !== undefined,
    });
  }),
);

export const makeServiceLayers = (
  options: {
    readonly telegramApiBase?: string;
    readonly labelerLayer?: Layer.Layer<Labeler>;
    readonly frameSourceLayer?: Layer.Layer<FrameSource>;
  } = {},
) => {
  const telegramBase = options.telegramApiBase;
  const telegramStack = (
    telegramBase === undefined ? makeTelegramClientLayer() : makeTelegramClientLayer(telegramBase)
  ).pipe(Layer.provide(FetchHttpClient.layer));

  const innerLabeler =
    options.labelerLayer === undefined
      ? GeminiLabelerLive.pipe(Layer.provide(LlmUsageLive))
      : options.labelerLayer;
  const labelStack = Layer.provideMerge(GatedLabelerLive, innerLabeler);

  const frameSourceLayer = options.frameSourceLayer ?? makeDahuaSnapshotSource();
  const notifierStack = NotifierLive.pipe(Layer.provide(telegramStack));
  const updatesStack = UpdatesLive.pipe(
    Layer.provide(telegramStack),
    Layer.provide(ActiveVisitLive),
  );

  return Layer.mergeAll(
    ImageOpsLive,
    LlmUsageLive,
    ActiveVisitLive,
    labelStack,
    receptionStateLayer,
    frameSourceLayer,
    notifierStack,
    updatesStack,
  );
};
