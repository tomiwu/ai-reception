import { Clock, Effect, Layer, Ref } from "effect";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import type { FaceBox } from "../core/faceBlur.ts";
import { decodeYunet, YUNET_INPUT_SIZE, yunetInput } from "../core/yunet.ts";
import { FaceDetector, FaceDetectorError } from "./FaceDetector.ts";

const MODEL_NAME = "yunet-onnx";
// OpenCV Zoo YuNet, MIT licence.
const MODEL_LICENCE = "MIT";

type Model = {
  readonly ort: typeof import("onnxruntime-node");
  readonly session: InferenceSession;
  readonly input: string;
  readonly output: string;
};

const detectorError = (reason: string) => new FaceDetectorError({ reason });

const errorFrom = (fallback: string) => (error: unknown) =>
  detectorError(error instanceof Error ? error.message : fallback);

const loadModel = (path: string): Effect.Effect<Model, FaceDetectorError> =>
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
): Effect.Effect<ReadonlyArray<FaceBox>, FaceDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const { width, height } = await sharp(jpeg).metadata();
      const rgb = await sharp(jpeg)
        .resize(YUNET_INPUT_SIZE, YUNET_INPUT_SIZE, { fit: "fill" })
        .removeAlpha()
        .raw()
        .toBuffer();
      const tensor = new model.ort.Tensor("float32", yunetInput(rgb), [
        1,
        3,
        YUNET_INPUT_SIZE,
        YUNET_INPUT_SIZE,
      ]);
      const result = await model.session.run({ [model.input]: tensor });
      const output = result[model.output];
      return {
        data: output?.data,
        dims: output?.dims,
        imageWidth: width ?? YUNET_INPUT_SIZE,
        imageHeight: height ?? YUNET_INPUT_SIZE,
      };
    },
    catch: errorFrom("onnx_inference_failed"),
  }).pipe(
    Effect.flatMap(({ data, dims, imageWidth, imageHeight }) => {
      if (!(data instanceof Float32Array) || dims === undefined || dims.length < 2) {
        return Effect.fail(detectorError("onnx_unexpected_output"));
      }
      const detectionCount = dims[dims.length - 2] ?? 0;
      const faces = decodeYunet(data, detectionCount, {
        imageWidth,
        imageHeight,
        minConfidence,
      });
      return faces === undefined
        ? Effect.fail(detectorError("onnx_unexpected_output"))
        : Effect.succeed(faces);
    }),
  );

export const makeOnnxYuNetFaceDetector = () =>
  Layer.effect(
    FaceDetector,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const modelPath = settings.faceModelPath;
      const minConfidence = settings.faceMinConfidence ?? 0.6;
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
          if (settings.faceBlur === "off") {
            return yield* Effect.fail(detectorError("face_blur_off"));
          }
          if (modelPath === undefined) {
            return yield* Effect.fail(detectorError("face_model_path_missing"));
          }
          const model = yield* loadOnce(modelPath);
          const started = yield* Clock.currentTimeMillis;
          const faces = yield* runModel(model, frameJpeg, minConfidence);
          if (!(yield* Ref.getAndSet(readyLogged, true))) {
            const inferenceMs = (yield* Clock.currentTimeMillis) - started;
            yield* Effect.logInfo({
              event: "face_detector_ready",
              model: MODEL_NAME,
              licence: MODEL_LICENCE,
              path: modelPath,
              inference_ms: inferenceMs,
            });
          }
          return faces;
        });

      return { detect, modelName: MODEL_NAME };
    }),
  );

export const FaceDetectorNoop = Layer.succeed(FaceDetector, {
  detect: () => Effect.succeed([]),
  modelName: "face-detector-off",
});
