import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Clock, Context, Data, Effect, Layer, Ref, Schema } from "effect";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import type { ZoneCrop } from "../frames/ImageOps.ts";
import type { ZoneLabel } from "./Labeler.ts";

const INPUT_SIZE = 224;
const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
const IMAGENET_STD = [0.229, 0.224, 0.225] as const;

const MetadataSchema = Schema.Struct({
  modelArchitecture: Schema.String,
  classes: Schema.Array(Schema.Literals(["0", "1", "2+"] as const)),
  zones: Schema.Struct({
    guest: Schema.Struct({ onnx: Schema.String }),
    staff: Schema.Struct({ onnx: Schema.String }),
  }),
});

type ZoneModels = {
  readonly ort: typeof import("onnxruntime-node");
  readonly guest: {
    readonly session: InferenceSession;
    readonly input: string;
    readonly output: string;
  };
  readonly staff: {
    readonly session: InferenceSession;
    readonly input: string;
    readonly output: string;
  };
  readonly modelName: string;
};

export class LocalClassifierError extends Data.TaggedError("LocalClassifierError")<{
  readonly reason: string;
}> {}

export class LocalClassifier extends Context.Service<
  LocalClassifier,
  {
    readonly label: (
      crops: ReadonlyArray<ZoneCrop>,
    ) => Effect.Effect<ReadonlyArray<ZoneLabel>, LocalClassifierError>;
    readonly modelName: string;
  }
>()("LocalClassifier") {}

const classifierError = (reason: string) => new LocalClassifierError({ reason });

const errorFrom = (fallback: string) => (error: unknown) =>
  classifierError(error instanceof Error ? error.message : fallback);

const fileExists = (path: string) =>
  Effect.tryPromise({
    try: () => access(path),
    catch: () => classifierError("local_model_path_missing"),
  });

const readMetadata = (dir: string) =>
  Effect.tryPromise({
    try: async () => {
      const text = await readFile(join(dir, "metadata.json"), "utf8");
      return JSON.parse(text) as unknown;
    },
    catch: errorFrom("metadata_read_failed"),
  }).pipe(
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(MetadataSchema)(json).pipe(
        Effect.mapError(() => classifierError("metadata_invalid")),
      ),
    ),
  );

const loadSession = (
  ort: typeof import("onnxruntime-node"),
  path: string,
): Effect.Effect<
  { readonly session: InferenceSession; readonly input: string; readonly output: string },
  LocalClassifierError
> =>
  Effect.tryPromise({
    try: () => ort.InferenceSession.create(path, { executionProviders: ["cpu"] }),
    catch: errorFrom("onnx_load_failed"),
  }).pipe(
    Effect.flatMap((session) => {
      const input = session.inputNames[0];
      const output = session.outputNames[0];
      return input === undefined || output === undefined
        ? Effect.fail(classifierError("onnx_model_has_no_input_or_output"))
        : Effect.succeed({ session, input, output });
    }),
  );

const loadModels = (dir: string): Effect.Effect<ZoneModels, LocalClassifierError> =>
  Effect.gen(function* () {
    yield* fileExists(join(dir, "guest.onnx"));
    yield* fileExists(join(dir, "staff.onnx"));
    const meta = yield* readMetadata(dir);
    const ort = yield* Effect.tryPromise({
      try: () => import("onnxruntime-node"),
      catch: errorFrom("onnx_runtime_missing"),
    });
    const guest = yield* loadSession(ort, join(dir, meta.zones.guest.onnx));
    const staff = yield* loadSession(ort, join(dir, meta.zones.staff.onnx));
    return { ort, guest, staff, modelName: meta.modelArchitecture };
  });

const softMax = (logits: ReadonlyArray<number>): ReadonlyArray<number> => {
  const max = Math.max(...logits);
  const exps = logits.map((value) => Math.exp(value - max));
  const sum = exps.reduce((left, right) => left + right, 0);
  return exps.map((value) => value / sum);
};

const classFromIndex = (index: number): number => Math.min(index, 2);

const tensorFromJpeg = (ort: typeof import("onnxruntime-node"), jpeg: Uint8Array) =>
  Effect.tryPromise({
    try: async () => {
      const rgb = await sharp(jpeg).resize(INPUT_SIZE, INPUT_SIZE).removeAlpha().raw().toBuffer();
      const plane = INPUT_SIZE * INPUT_SIZE;
      const data = new Float32Array(3 * plane);
      for (let index = 0; index < plane; index += 1) {
        const offset = index * 3;
        const r = rgb[offset] ?? 0;
        const g = rgb[offset + 1] ?? 0;
        const b = rgb[offset + 2] ?? 0;
        data[index] = (r / 255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
        data[index + plane] = (g / 255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
        data[index + 2 * plane] = (b / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
      }
      return new ort.Tensor("float32", data, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    },
    catch: errorFrom("crop_decode_failed"),
  });

const predictZone = (
  models: ZoneModels,
  zone: "guest" | "staff",
  crop: ZoneCrop,
): Effect.Effect<ZoneLabel, LocalClassifierError> =>
  Effect.gen(function* () {
    const session = zone === "guest" ? models.guest : models.staff;
    const tensor = yield* tensorFromJpeg(models.ort, crop.jpeg);
    const result = yield* Effect.tryPromise({
      try: () => session.session.run({ [session.input]: tensor }),
      catch: errorFrom("onnx_inference_failed"),
    });
    const output = result[session.output]?.data;
    if (!(output instanceof Float32Array)) {
      return yield* Effect.fail(classifierError("onnx_unexpected_output"));
    }
    const probs = softMax([...output]);
    let best = 0;
    let confidence = probs[0] ?? 0;
    for (let index = 1; index < probs.length; index += 1) {
      const value = probs[index] ?? 0;
      if (value > confidence) {
        best = index;
        confidence = value;
      }
    }
    return {
      zone,
      persons: classFromIndex(best),
      confidence,
      model: models.modelName,
      at: crop.at,
    };
  });

export const makeLocalClassifier = () =>
  Layer.effect(
    LocalClassifier,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const modelRef = yield* Ref.make<ZoneModels | undefined>(undefined);
      const skipLogged = yield* Ref.make(false);
      const unavailable = yield* Ref.make(false);
      const errorLogged = yield* Ref.make<number | undefined>(undefined);
      const WARN_INTERVAL_MS = 60_000;

      const active = settings.localMode === "shadow" || settings.localMode === "on";
      const modelDir = settings.localModelDir;

      const warnOnce = (now: number, message: Record<string, string>) =>
        Ref.modify(errorLogged, (last): readonly [boolean, number | undefined] => {
          const due = last === undefined || now - last >= WARN_INTERVAL_MS;
          return [due, due ? now : last];
        }).pipe(Effect.flatMap((due) => (due ? Effect.logWarning(message) : Effect.void)));

      const models = (now: number) =>
        Effect.gen(function* () {
          if (!active) {
            return yield* Effect.fail(classifierError("local_mode_off"));
          }
          if (yield* Ref.get(unavailable)) {
            return yield* Effect.fail(classifierError("local_classifier_unavailable"));
          }
          if (modelDir === undefined) {
            if (!(yield* Ref.getAndSet(skipLogged, true))) {
              yield* Effect.logWarning({
                event: "local_classifier_skipped",
                reason: "model_dir_missing",
              });
            }
            yield* Ref.set(unavailable, true);
            return yield* Effect.fail(classifierError("local_model_dir_missing"));
          }
          const cached = yield* Ref.get(modelRef);
          if (cached !== undefined) {
            return cached;
          }
          return yield* loadModels(modelDir).pipe(
            Effect.tap((value) => Ref.set(modelRef, value)),
            Effect.tapError(() =>
              Ref.getAndSet(skipLogged, true).pipe(
                Effect.flatMap((first) =>
                  Effect.gen(function* () {
                    yield* Ref.set(unavailable, true);
                    if (first) {
                      yield* Effect.logWarning({
                        event: "local_classifier_skipped",
                        reason: "model_load_failed",
                      });
                    }
                  }),
                ),
              ),
            ),
          );
        }).pipe(
          Effect.catchTag("LocalClassifierError", (error) =>
            warnOnce(now, { event: "local_classifier_failed", reason: error.reason }).pipe(
              Effect.andThen(Effect.fail(error)),
            ),
          ),
        );

      const label = (crops: ReadonlyArray<ZoneCrop>) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const loaded = yield* models(now);
          const labels: Array<ZoneLabel> = [];
          for (const crop of crops) {
            labels.push(yield* predictZone(loaded, crop.zone, crop));
          }
          return labels;
        });

      return { label, modelName: "local-classifier" };
    }),
  );

export const LocalClassifierNoop = Layer.succeed(LocalClassifier, {
  label: () => Effect.fail(classifierError("local_mode_off")),
  modelName: "local-off",
});
