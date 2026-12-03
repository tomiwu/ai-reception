import { Clock, Effect, Layer, Ref } from "effect";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import type { FaceBox } from "../core/faceBlur.ts";
import { decodeYunet, YUNET_INPUT_SIZE, yunetInput, yunetOutputNames } from "../core/yunet.ts";
import { FaceDetector, FaceDetectorError } from "./FaceDetector.ts";

const MODEL_NAME = "yunet-onnx";
// OpenCV Zoo YuNet, MIT licence.
const MODEL_LICENCE = "MIT";

type Model = {
  readonly ort: typeof import("onnxruntime-node");
  readonly session: InferenceSession;
  readonly input: string;
};

const detectorError = (reason: string) => new FaceDetectorError({ reason });

const errorFrom = (fallback: string) => (error: unknown) =>
  detectorError(error instanceof Error ? error.message : fallback);

// The native binding loads only on the first detect call.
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
      return input === undefined
        ? Effect.fail(detectorError("onnx_model_has_no_input"))
        : Effect.succeed({ ort, session, input });
    }),
  );

const runModel = (
  model: Model,
  jpeg: Uint8Array,
  minConfidence: number,
): Effect.Effect<ReadonlyArray<FaceBox>, FaceDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const image = sharp(jpeg);
      const { width, height } = await image.metadata();
      const rgb = await image
        .resize(YUNET_INPUT_SIZE, YUNET_INPUT_SIZE, {
          fit: "contain",
          position: "left top",
          background: { r: 0, g: 0, b: 0 },
        })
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
      const outputs: Record<string, Float32Array | undefined> = {};
      for (const name of yunetOutputNames) {
        const data = result[name]?.data;
        outputs[name] = data instanceof Float32Array ? data : undefined;
      }
      return { outputs, width, height };
    },
    catch: errorFrom("onnx_inference_failed"),
  }).pipe(
    Effect.flatMap(({ outputs, width, height }) => {
      const faces = decodeYunet(outputs, { imageWidth: width, imageHeight: height, minConfidence });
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
          if (modelPath === undefined) {
            return yield* Effect.fail(detectorError("face_model_path_missing"));
          }
          const model = yield* loadOnce(modelPath);
          const started = yield* Clock.currentTimeMillis;
          const faces = yield* runModel(model, frameJpeg, minConfidence);
          if (!(yield* Ref.getAndSet(readyLogged, true))) {
            yield* Effect.logInfo({
              event: "face_detector_ready",
              model: MODEL_NAME,
              licence: MODEL_LICENCE,
              path: modelPath,
              inference_ms: (yield* Clock.currentTimeMillis) - started,
            });
          }
          return faces;
        });

      return { detect, modelName: MODEL_NAME };
    }),
  );
