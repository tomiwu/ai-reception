import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { MANIFEST_HEADER } from "../../src/core/dataset/manifestCsv.ts";
import { parseEvalArgs, runDatasetEval } from "../../src/tools/datasetEval.ts";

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
          "guest/train/person/1000-guest.jpg,guest,train,person,1,human_explicit,0,0.8,m1,1000,1000,\n";
        yield* Effect.promise(() => writeFile(join(dir, "manifest.csv"), manifest, "utf8"));
        const predictions =
          "path,class,confidence\nguest/train/person/1000-guest.jpg,person,0.9\nother.jpg,empty,0.9\n";
        const predPath = join(dir, "predictions.csv");
        yield* Effect.promise(() => writeFile(predPath, predictions, "utf8"));

        yield* runDatasetEval({
          datasetDir: dir,
          predictionsPath: predPath,
          truth: "explicit",
          jsonOut: undefined,
        });

        const json = JSON.parse(
          yield* Effect.promise(() => readFile(join(dir, "eval.json"), "utf8")),
        ) as {
          predictions: number;
          unmatchedPredictions: number;
          groups: Array<{
            modelVsHuman: { accuracy: number };
            modelVsLlm: { accuracy: number };
            llmVsHuman: { accuracy: number };
          }>;
        };
        expect(json.predictions).toBe(2);
        expect(json.unmatchedPredictions).toBe(1);
        expect(json.groups[0]?.modelVsHuman.accuracy).toBe(1);
        expect(json.groups[0]?.modelVsLlm.accuracy).toBe(0);
        expect(json.groups[0]?.llmVsHuman.accuracy).toBe(0);
      }),
    ),
  );

  it.effect("fails when the manifest is missing", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const error = yield* runDatasetEval({
          datasetDir: dir,
          predictionsPath: join(dir, "predictions.csv"),
          truth: "explicit",
          jsonOut: undefined,
        }).pipe(Effect.flip);
        expect(error.reason).toContain("missing file");
      }),
    ),
  );
});

describe("dataset eval arguments", () => {
  it("parses the options and checks --truth", () => {
    expect(parseEvalArgs(["--dataset", "d", "--predictions", "p.csv"])).toEqual({
      datasetDir: "d",
      predictionsPath: "p.csv",
      truth: "explicit",
      jsonOut: undefined,
    });
    expect(parseEvalArgs(["--dataset", "d", "--predictions", "p.csv", "--truth", "human"])).toEqual(
      expect.objectContaining({ truth: "human" }),
    );
    expect(parseEvalArgs(["--dataset", "d", "--predictions", "p.csv", "--truth", "all"])).toBe(
      "bad value for --truth: all",
    );
    expect(parseEvalArgs(["--dataset", "d"])).toBe(
      "missing --dataset <dir> or --predictions <file.csv>",
    );
  });
});
