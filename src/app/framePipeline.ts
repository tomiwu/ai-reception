import { Effect, Ref, Stream } from "effect";
import { SettingsConfig } from "../config/Config.js";
import type { Zone, ZoneShape } from "../core/zones.js";
import type { Frame, FrameSourceError } from "../frames/FrameSource.js";
import { ImageOps } from "../frames/ImageOps.js";
import { GatedLabeler, type GatedZoneLabel } from "../label/GatedLabeler.js";
import { ReceptionStateService } from "./ReceptionStateService.js";

export const runFramePipeline = (frames: Stream.Stream<Frame, FrameSourceError>) =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const imageOps = yield* ImageOps;
    const labeler = yield* GatedLabeler;
    const reception = yield* ReceptionStateService;
    const labeling = yield* Ref.make(false);

    const zoneDefs: ReadonlyArray<{ readonly zone: Zone; readonly shape: ZoneShape }> = [
      { zone: "guest", shape: settings.guestZone },
      ...(settings.staffZone === undefined
        ? []
        : [{ zone: "staff" as const, shape: settings.staffZone }]),
    ];
    const maxSide = settings.cropMaxSide ?? 512;

    const processFrame = (frame: Frame) =>
      Effect.gen(function* () {
        const busy = yield* Ref.get(labeling);
        if (busy) {
          yield* Effect.logDebug({ event: "frame_dropped", reason: "label_in_flight" });
          return;
        }
        yield* Ref.set(labeling, true);
        yield* Effect.gen(function* () {
          const crops = yield* Effect.forEach(
            zoneDefs,
            ({ zone, shape }) =>
              imageOps.crop({
                jpeg: frame.jpeg,
                zone,
                shape,
                at: frame.at,
                maxSide,
              }),
            { concurrency: "unbounded" },
          );
          const labels = yield* labeler
            .label(crops)
            .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<GatedZoneLabel>)));
          const withFrameTime = labels.map((label) => ({ ...label, at: frame.at }));
          if (withFrameTime.length > 0) {
            yield* reception.observe(withFrameTime);
          }
        }).pipe(Effect.ensuring(Ref.set(labeling, false)));
      });

    const safeFrames = frames.pipe(Stream.catchCause(() => Stream.empty));
    yield* safeFrames.pipe(
      Stream.runForEach((frame) =>
        processFrame(frame).pipe(
          Effect.catchTag("ImageDecodeError", (error) =>
            Effect.logWarning({ event: "zone_crop_failed", reason: error.reason }),
          ),
        ),
      ),
    );
  });
