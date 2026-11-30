import { Effect, Option, Ref, Stream } from "effect";
import { type Settings, SettingsConfig } from "../config/Config.ts";
import { LatestFrame } from "../frames/LatestFrame.ts";
import type { Zone, ZoneShape } from "../core/zones.ts";
import type { Frame, FrameSourceError } from "../frames/FrameSource.ts";
import { ImageOps } from "../frames/ImageOps.ts";
import { GatedLabeler } from "../label/GatedLabeler.ts";
import { LabelStore } from "../label/LabelStore.ts";
import { Review } from "../notify/Review.ts";
import { ReceptionStateService } from "./ReceptionStateService.ts";

const zoneShapes = (
  settings: Settings,
): ReadonlyArray<{ readonly zone: Zone; readonly shape: ZoneShape }> =>
  settings.staffZone === undefined
    ? [{ zone: "guest", shape: settings.guestZone }]
    : [
        { zone: "guest", shape: settings.guestZone },
        { zone: "staff", shape: settings.staffZone },
      ];

// One crop for each zone in the settings.
export const cropZones = (settings: Settings, frame: Frame) =>
  Effect.gen(function* () {
    const imageOps = yield* ImageOps;
    return yield* Effect.forEach(
      zoneShapes(settings),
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

    const storeZones =
      settings.staffZone === undefined
        ? { guest: settings.guestZone }
        : { guest: settings.guestZone, staff: settings.staffZone };

    const processFrame = (frame: Frame) =>
      Effect.gen(function* () {
        yield* Ref.set(latestFrame, Option.some(frame));
        const crops = yield* cropZones(settings, frame);
        const outcome = yield* labeler.label(crops);
        const labels = outcome.labels;
        yield* labelStore.save({
          frame,
          crops,
          labels,
          gate: outcome.gate,
          zones: storeZones,
        });
        // The gated labeler can give old labels again. The frame time moves the debounce on.
        yield* reception.observe(labels.map((label) => ({ ...label, at: frame.at })));
        const snap = yield* reception.current;
        const change = snap.recentChanges.find((event) => event.at === frame.at);
        yield* review.consider({
          frame,
          crops,
          labels,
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
