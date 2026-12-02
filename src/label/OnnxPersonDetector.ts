import { Clock, Effect, Layer, Ref } from "effect";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import type { PersonBox } from "../core/personFilter.ts";
import { decodeYolox, YOLOX_INPUT_SIZE, YOLOX_PAD, yoloxInput } from "../core/yolox.ts";
import { PersonDetector, PersonDetectorError } from "./PersonDetector.ts";

const MODEL_NAME = "yolox-nano-onnx";
// Same licence as in docs/models.md.
const MODEL_LICENCE = "Apache-2.0";

type Model = {
  readonly ort: typeof import("onnxruntime-node");
  readonly session: InferenceSession;
  readonly input: string;
  readonly output: string;
};

const detectorError = (reason: string) => new PersonDetectorError({ reason });

const errorFrom = (fallback: string) => (error: unknown) =>
  detectorError(error instanceof Error ? error.message : fallback);

// The native binding loads only when the filter is on.
const loadModel = (path: string): Effect.Effect<Model, PersonDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const ort = await import("onnxruntime-node");
      const session = await ort.InferenceSession.create(path, { executionProviders: ["cpu"] });
      return { ort, session };
    },
    catch: errorFrom("onnx_load_failed"),
  }).pipe(
    Effect.flatMap(({ ort, session }) => {
      const input = session.inputNames[0];
      const output = session.outputNames[0];
      return input === undefined || output === undefined
        ? Effect.fail(detectorError("onnx_model_has_no_input_or_output"))
        : Effect.succeed({ ort, session, input, output });
    }),
  );

const runModel = (
  model: Model,
  jpeg: Uint8Array,
  minConfidence: number,
): Effect.Effect<ReadonlyArray<PersonBox>, PersonDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const image = sharp(jpeg);
      const { width, height } = await image.metadata();
      const rgb = await image
        .resize(YOLOX_INPUT_SIZE, YOLOX_INPUT_SIZE, {
          fit: "contain",
          position: "left top",
          background: { r: YOLOX_PAD, g: YOLOX_PAD, b: YOLOX_PAD },
        })
        .removeAlpha()
        .raw()
        .toBuffer();
      const tensor = new model.ort.Tensor("float32", yoloxInput(rgb), [
        1,
        3,
        YOLOX_INPUT_SIZE,
        YOLOX_INPUT_SIZE,
      ]);
      const result = await model.session.run({ [model.input]: tensor });
      return { data: result[model.output]?.data, width, height };
    },
    catch: errorFrom("onnx_inference_failed"),
  }).pipe(
    Effect.flatMap(({ data, width, height }) => {
      const boxes =
        data instanceof Float32Array
          ? decodeYolox(data, { imageWidth: width, imageHeight: height, minConfidence })
          : undefined;
      return boxes === undefined
        ? Effect.fail(detectorError("onnx_unexpected_output"))
        : Effect.succeed(boxes);
    }),
  );

export const makeOnnxPersonDetector = () =>
  Layer.effect(
    PersonDetector,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const modelPath = settings.personModelPath;
      const minConfidence = settings.personMinConfidence ?? 0.5;
      // Keep only a loaded model, so a load failure is tried again on the next frame.
      const modelRef = yield* Ref.make<Model | undefined>(undefined);
      const readyLogged = yield* Ref.make(false);

      const loadOnce = (path: string) =>
        Effect.flatMap(Ref.get(modelRef), (cached) =>
          cached === undefined
            ? loadModel(path).pipe(Effect.tap((model) => Ref.set(modelRef, model)))
            : Effect.succeed(cached),
        );

      const detect = (frameJpeg: Uint8Array) =>
        Effect.gen(function* () {
          if (settings.personFilter !== "on") {
            return yield* Effect.fail(detectorError("person_filter_off"));
          }
          if (modelPath === undefined) {
            return yield* Effect.fail(detectorError("person_model_path_missing"));
          }
          const model = yield* loadOnce(modelPath);
          const started = yield* Clock.currentTimeMillis;
          const boxes = yield* runModel(model, frameJpeg, minConfidence);
          if (!(yield* Ref.getAndSet(readyLogged, true))) {
            yield* Effect.logInfo({
              event: "person_detector_ready",
              model: MODEL_NAME,
              licence: MODEL_LICENCE,
              path: modelPath,
              inference_ms: (yield* Clock.currentTimeMillis) - started,
            });
          }
          return boxes;
        });

      return { detect, modelName: MODEL_NAME };
    }),
  );
