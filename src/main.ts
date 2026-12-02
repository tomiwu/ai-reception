import { Effect } from "effect";
import { makeServiceLayers } from "./app/layers.ts";
import { runService } from "./app/service.ts";
import type { SettingsConfig } from "./config/Config.ts";
import { runEntry } from "./entry.ts";
import type { FrameSourceError } from "./frames/FrameSource.ts";
runEntry(
  runService.pipe(Effect.provide(makeServiceLayers())) as Effect.Effect<
    void,
    FrameSourceError,
    SettingsConfig
  >,
);
