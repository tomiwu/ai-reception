import { Clock, Effect, Option, Ref, Stream } from "effect";
import {
  type Settings,
  SettingsConfig,
  usesLocalForState,
  usesLocalShadow,
} from "../config/Config.ts";
import { configuredZones } from "../core/zones.ts";
import type { Frame, FrameSourceError } from "../frames/FrameSource.ts";
import { ImageOps, type ZoneCrop } from "../frames/ImageOps.ts";
import { LatestFrame } from "../frames/LatestFrame.ts";
import { GatedLabeler } from "../label/GatedLabeler.ts";
import { LabelStore } from "../label/LabelStore.ts";
import { LocalClassifier } from "../label/LocalClassifier.ts";
import { ShadowStore } from "../label/ShadowStore.ts";
import { Review } from "../notify/Review.ts";
import { AlertFrames, qualifiesAlertPhoto } from "./AlertFrames.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";

const LOCAL_WARN_MS = 60_000;

// One crop for each zone in the settings.
export const cropZones = (settings: Settings, frame: Frame) =>
  Effect.gen(function* () {
    const imageOps = yield* ImageOps;
    return yield* Effect.forEach(
      configuredZones(settings),
      ({ zone, shape }) =>
        imageOps.crop({
          jpeg: frame.jpeg,
          zone,
          shape,
          at: frame.at,
          maxSide: settings.cropMaxSide ?? 512,
        }),
      { concurrency: "unbounded" },
    );
  });

// The frame stream is pull-based. It does not capture a frame while this pipeline
// works on the last one. Thus a slow label call does not queue frames.
export const runFramePipeline = (frames: Stream.Stream<Frame, FrameSourceError>) =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const labeler = yield* GatedLabeler;
    const reception = yield* ReceptionStateService;
    const labelStore = yield* LabelStore;
    const review = yield* Review;
    const latestFrame = yield* LatestFrame;
    const alertFrames = Option.getOrUndefined(yield* Effect.serviceOption(AlertFrames));
    const localClassifier = yield* LocalClassifier;
    const shadowStore = yield* ShadowStore;
    const shadowMode = usesLocalShadow(settings.localMode);
    const localOn = usesLocalForState(settings.localMode);
    const lastLocalWarnAt = yield* Ref.make<number | undefined>(undefined);
    const occupancySettings = {
      occupiedFrames: settings.occupiedFrames ?? 2,
      emptyFrames: settings.emptyFrames ?? 2,
      minConfidence: settings.minConfidence ?? 0.5,
    };
    const hasStaffZone = settings.staffZone !== undefined;

    // A skip is already logged. Other local errors log once per minute.
    const localLabels = (crops: ReadonlyArray<ZoneCrop>) =>
      localClassifier.label(crops).pipe(
        Effect.catchTag("LocalClassifierError", (error) =>
          Effect.gen(function* () {
            if (error.logged === true) {
              return undefined;
            }
            const now = yield* Clock.currentTimeMillis;
            const last = yield* Ref.get(lastLocalWarnAt);
            if (last !== undefined && now - last < LOCAL_WARN_MS) {
              return undefined;
            }
            yield* Ref.set(lastLocalWarnAt, now);
            yield* Effect.logWarning({ event: "local_classifier_failed", reason: error.reason });
            return undefined;
          }),
        ),
      );

    const storeZones =
      settings.staffZone === undefined
        ? { guest: settings.guestZone }
        : { guest: settings.guestZone, staff: settings.staffZone };

    const processFrame = (frame: Frame) =>
      Effect.gen(function* () {
        yield* Ref.set(latestFrame, Option.some(frame));
        yield* alertFrames?.noteFrame(frame.at) ?? Effect.void;
        const crops = yield* cropZones(settings, frame);
        const outcome = yield* labeler.label({ frameJpeg: frame.jpeg, crops });
        const labels = outcome.labels;
        const chosen = outcome.chosen;
        if (localOn && chosen !== undefined && !labels.some((label) => label.reused)) {
          yield* Effect.logInfo({
            event: "local_mode_label",
            mode: "on",
            chosen,
            confidences: labels.map((label) => ({
              zone: label.zone,
              confidence: label.confidence,
            })),
          });
        }
        yield* labelStore.save({
          frame,
          crops,
          labels,
          gate: outcome.gate,
          zones: storeZones,
          filter: outcome.filter,
        });
        if (
          alertFrames !== undefined &&
          qualifiesAlertPhoto(labels, occupancySettings, hasStaffZone)
        ) {
          yield* alertFrames.noteAlertPhotoCandidate(frame);
        }
        // The gated labeler can give old labels again. The frame time moves the debounce on.
        yield* reception.observe(labels.map((label) => ({ ...label, at: frame.at })));
        const snapshot = yield* reception.current;
        if (shadowMode) {
          const local = localOn ? outcome.local : yield* localLabels(crops);
          const llm =
            localOn && outcome.chosen === "local"
              ? []
              : localOn
                ? labels.filter((label) => label.source === "llm")
                : labels;
          yield* shadowStore.save({
            frameId: String(frame.at),
            at: frame.at,
            receptionState: snapshot.state,
            llm,
            local,
            filter: outcome.filter,
            ...(localOn && outcome.chosen !== undefined ? { chosen: outcome.chosen } : {}),
          });
        }
        const change = snapshot.recentChanges.find((event) => event.at === frame.at);
        const localForReview = outcome.local?.map((label) => ({
          zone: label.zone,
          persons: label.persons,
        }));
        yield* review.consider({
          frame,
          labels,
          ...(localForReview === undefined ? {} : { localLabels: localForReview }),
          ...(change === undefined ? {} : { zoneChange: change.zone }),
        });
      }).pipe(
        Effect.catchTag("ImageDecodeError", (error) =>
          Effect.logWarning({ event: "zone_crop_failed", reason: error.reason }),
        ),
        Effect.catch((error) => Effect.logWarning({ event: "label_failed", error: error._tag })),
      );

    yield* Stream.runForEach(frames, processFrame);
  });
