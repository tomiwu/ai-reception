import { NodeFileSystem } from "@effect/platform-node";
import { Console, Effect, Layer } from "effect";
import { runProbe } from "./app/probe.ts";
import { makeDahuaSnapshotSource } from "./frames/dahua/DahuaSnapshotSource.ts";
import { ImageOpsLive } from "./frames/ImageOps.ts";
import { GeminiLabelerLive } from "./label/gemini/GeminiLabeler.ts";
import { LlmUsageLive } from "./label/LlmUsage.ts";
import { runEntry } from "./entry.ts";

// Usage: npm run probe -- [out dir] [--label]
const args = process.argv.slice(2);
const outDir = args.find((arg) => !arg.startsWith("-")) ?? "./probe-out";
const label = args.includes("--label");

const probeLayer = Layer.mergeAll(
  makeDahuaSnapshotSource(),
  ImageOpsLive,
  NodeFileSystem.layer,
  GeminiLabelerLive,
).pipe(Layer.provideMerge(LlmUsageLive));

runEntry(
  runProbe({ outDir, label }).pipe(
    Effect.tap((result) =>
      result === undefined ? Effect.void : Console.log(JSON.stringify(result, null, 2)),
    ),
    Effect.provide(probeLayer),
  ),
);
