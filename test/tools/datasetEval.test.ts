import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { MANIFEST_HEADER } from "../../src/core/dataset/manifestCsv.ts";
import { runDatasetEval } from "../../src/tools/datasetEval.ts";

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "dataset-eval-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

describe("dataset eval tool", () => {
  it.effect("writes eval.json from manifest and predictions", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const manifest =
          `${MANIFEST_HEADER}\n` +
          "guest/train/person/1000-guest.jpg,guest,train,person,1,human_explicit,1,0.8,m1,1000,1000,\n";
        yield* Effect.promise(() => writeFile(join(dir, "manifest.csv"), manifest, "utf8"));
        const predictions = "path,class,confidence\nguest/train/person/1000-guest.jpg,person,0.9\n";
        const predPath = join(dir, "predictions.csv");
        yield* Effect.promise(() => writeFile(predPath, predictions, "utf8"));

        yield* runDatasetEval({
          datasetDir: dir,
          predictionsPath: predPath,
          truth: "explicit",
          jsonOut: join(dir, "eval.json"),
        });

        const json = JSON.parse(
          yield* Effect.promise(() => readFile(join(dir, "eval.json"), "utf8")),
        ) as {
          groups: Array<{ modelVsHuman: { accuracy: number } }>;
        };
        expect(json.groups[0]?.modelVsHuman.accuracy).toBe(1);
      }),
    ),
  );
});
