import { Effect } from "effect";
import { makeServiceLayers } from "./app/layers.ts";
import { runService } from "./app/service.ts";
import { runEntry } from "./entry.ts";

runEntry(
  runService.pipe(Effect.provide(makeServiceLayers())) as Effect.Effect<
    void,
    import("./frames/FrameSource.ts").FrameSourceError,
    import("./config/Config.ts").SettingsConfig
  >,
);
