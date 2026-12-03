import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import { FrameSource } from "../frames/FrameSource.ts";
import { FaceBlur } from "../label/FaceBlur.ts";
import { Labeler, type ZoneLabel } from "../label/Labeler.ts";
import { LlmUsage, type LlmUsageSnapshot } from "../label/LlmUsage.ts";
import { cropZones } from "./framePipeline.ts";

export type ProbeOptions = {
  readonly outDir: string;
  readonly label: boolean;
};

export type ProbeLabels = {
  readonly labels: ReadonlyArray<ZoneLabel>;
  readonly tokens: LlmUsageSnapshot;
};

// Takes one frame. Writes `frame.jpg` and `crop-<zone>.jpg` to `outDir`.
// With `label`, calls the labeler once and gives the labels and the token counts.
// The labeler gets the crops with blurred faces, as in the frame pipeline.
export const runProbe = (options: ProbeOptions) =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const fs = yield* FileSystem.FileSystem;
    const frame = yield* (yield* FrameSource).capture();
    const crops = yield* cropZones(settings, frame);
    yield* fs.makeDirectory(options.outDir, { recursive: true });
    yield* fs.writeFile(join(options.outDir, "frame.jpg"), frame.jpeg);
    yield* Effect.forEach(crops, (crop) =>
      fs.writeFile(join(options.outDir, `crop-${crop.zone}.jpg`), crop.jpeg),
    );
    if (!options.label) {
      return undefined;
    }
    const llmCrops = yield* (yield* FaceBlur).llmCrops({
      frameJpeg: frame.jpeg,
      crops,
      personBoxes: undefined,
    });
    const labels = yield* (yield* Labeler).label(llmCrops);
    const tokens = yield* (yield* LlmUsage).drain();
    return { labels, tokens } satisfies ProbeLabels;
  });
