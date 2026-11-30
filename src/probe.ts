import { NodeRuntime } from "@effect/platform-node";
import { Cause, type Effect as EffectType, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, ConfigLive, SettingsConfig } from "./config/Config.js";
import type { Zone } from "./core/zones.js";
import { makeDahuaSnapshotSource } from "./frames/dahua/DahuaSnapshotSource.js";
import { FrameSource } from "./frames/FrameSource.js";
import { ImageOps, ImageOpsLive } from "./frames/ImageOps.js";
import { GatedLabeler, GatedLabelerLive } from "./label/GatedLabeler.js";
import { GeminiLabelerLive } from "./label/gemini/GeminiLabeler.js";
import { LlmUsage, LlmUsageLive } from "./label/LlmUsage.js";
import { jsonLoggerLayer } from "./logging/jsonLogger.js";

const logLevelFromEnv = (): "debug" | "info" | "warning" | "error" => {
  const raw = process.env.AI_RECEPTION_LOG_LEVEL;
  if (raw === "debug" || raw === "info" || raw === "warning" || raw === "error") {
    return raw;
  }
  return "info";
};

const parseArgs = (
  argv: ReadonlyArray<string>,
): { readonly outDir: string; readonly label: boolean } => {
  let outDir = "./probe-out";
  let label = false;
  for (const arg of argv) {
    if (arg === "--label") {
      label = true;
      continue;
    }
    if (!arg.startsWith("-")) {
      outDir = arg;
    }
  }
  return { outDir, label };
};

const probeLayer = Layer.mergeAll(ImageOpsLive, LlmUsageLive).pipe(
  Layer.provideMerge(GeminiLabelerLive),
  Layer.provideMerge(GatedLabelerLive),
  Layer.provideMerge(makeDahuaSnapshotSource()),
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.provide(ConfigLive),
);

const runProbe = (outDir: string, withLabel: boolean) =>
  Effect.gen(function* () {
    const settings = yield* SettingsConfig;
    const source = yield* FrameSource;
    const imageOps = yield* ImageOps;
    const frame = yield* source.capture();
    yield* Effect.tryPromise({
      try: () => mkdir(outDir, { recursive: true }),
      catch: () => new Error("mkdir failed"),
    }).pipe(Effect.orDie);
    yield* Effect.tryPromise({
      try: () => writeFile(join(outDir, "frame.jpg"), frame.jpeg),
      catch: (error) => new Error(error instanceof Error ? error.message : "Write failed"),
    }).pipe(Effect.orDie);
    const maxSide = settings.cropMaxSide ?? 512;
    const zones: ReadonlyArray<{ readonly zone: Zone; readonly shape: typeof settings.guestZone }> =
      [
        { zone: "guest", shape: settings.guestZone },
        ...(settings.staffZone === undefined
          ? []
          : [{ zone: "staff" as const, shape: settings.staffZone }]),
      ];
    const crops = yield* Effect.forEach(zones, ({ zone, shape }) =>
      imageOps.crop({ jpeg: frame.jpeg, zone, shape, at: frame.at, maxSide }),
    );
    yield* Effect.forEach(crops, (crop) =>
      Effect.tryPromise({
        try: () => writeFile(join(outDir, `crop-${crop.zone}.jpg`), crop.jpeg),
        catch: (error) => new Error(error instanceof Error ? error.message : "Write failed"),
      }).pipe(Effect.orDie),
    );
    if (!withLabel) {
      return;
    }
    const labeler = yield* GatedLabeler;
    const usage = yield* LlmUsage;
    const labels = yield* labeler.label(crops);
    const snapshot = yield* usage.drain();
    yield* Effect.sync(() => {
      process.stdout.write(`${JSON.stringify({ labels, tokens: snapshot }, null, 2)}\n`);
    });
  });

const { outDir, label } = parseArgs(process.argv.slice(2));

const program = runProbe(outDir, label).pipe(
  Effect.provide(jsonLoggerLayer(logLevelFromEnv())),
  Effect.provide(probeLayer),
);

const onConfigError = (error: ConfigError) =>
  Effect.sync(() => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });

const mainEffect = program.pipe(
  Effect.catchIf(ConfigError.is, onConfigError),
  Effect.catchCause((cause) =>
    Effect.sync(() => {
      if (!Cause.hasInterruptsOnly(cause)) {
        process.stderr.write(`${Cause.pretty(cause)}\n`);
        process.exitCode = 1;
      }
    }),
  ),
) as unknown as EffectType.Effect<void, never, never>;

NodeRuntime.runMain(mainEffect, { disableErrorReporting: true });
