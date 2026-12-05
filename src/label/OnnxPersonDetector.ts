import { Clock, Effect, Layer, Ref } from "effect";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import { SettingsConfig } from "../config/Config.ts";
import { cropBoxesToFrame, isAlertCandidate, type PersonBox } from "../core/personFilter.ts";
import { decodeYolox, YOLOX_DEFAULT_INPUT_SIZE, YOLOX_PAD, yoloxInput } from "../core/yolox.ts";
import { boundingBox, configuredZones, expandPixelBox, type ZoneShape } from "../core/zones.ts";
import { PersonDetector, PersonDetectorError } from "./PersonDetector.ts";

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
const loadModel = (path: string, threads: number): Effect.Effect<Model, PersonDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const ort = await import("onnxruntime-node");
      const session = await ort.InferenceSession.create(path, {
        executionProviders: ["cpu"],
        intraOpNumThreads: threads,
        interOpNumThreads: threads,
      });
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

const runModelOnJpeg = (
  model: Model,
  jpeg: Uint8Array,
  minConfidence: number,
  inputSize: number,
): Effect.Effect<
  { readonly boxes: ReadonlyArray<PersonBox>; readonly width: number; readonly height: number },
  PersonDetectorError
> =>
  Effect.tryPromise({
    try: async () => {
      const image = sharp(jpeg);
      const { width, height } = await image.metadata();
      const frameWidth = width ?? 0;
      const frameHeight = height ?? 0;
      const rgb = await image
        .resize(inputSize, inputSize, {
          fit: "contain",
          position: "left top",
          background: { r: YOLOX_PAD, g: YOLOX_PAD, b: YOLOX_PAD },
        })
        .removeAlpha()
        .raw()
        .toBuffer();
      const tensor = new model.ort.Tensor("float32", yoloxInput(rgb, inputSize), [
        1,
        3,
        inputSize,
        inputSize,
      ]);
      const result = await model.session.run({ [model.input]: tensor });
      return { data: result[model.output]?.data, frameWidth, frameHeight };
    },
    catch: errorFrom("onnx_inference_failed"),
  }).pipe(
    Effect.flatMap(({ data, frameWidth, frameHeight }) => {
      const boxes =
        data instanceof Float32Array
          ? decodeYolox(data, {
              imageWidth: frameWidth,
              imageHeight: frameHeight,
              minConfidence,
              inputSize,
            })
          : undefined;
      return boxes === undefined
        ? Effect.fail(detectorError("onnx_unexpected_output"))
        : Effect.succeed({ boxes, width: frameWidth, height: frameHeight });
    }),
  );

const extractCropJpeg = (
  jpeg: Uint8Array,
  crop: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  },
): Effect.Effect<Uint8Array, PersonDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const buffer = await sharp(jpeg)
        .extract({
          left: crop.left,
          top: crop.top,
          width: crop.width,
          height: crop.height,
        })
        .jpeg()
        .toBuffer();
      return new Uint8Array(buffer);
    },
    catch: errorFrom("staff_crop_extract_failed"),
  });

const modelNameFor = (inputSize: number): string =>
  inputSize === 416 ? "yolox-nano-onnx" : "yolox-s-onnx";

export const makeOnnxPersonDetector = () =>
  Layer.effect(
    PersonDetector,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const modelPath = settings.personModelPath;
      const minConfidence = settings.personMinConfidence ?? 0.5;
      const staffMinConfidence = settings.staffMinConfidence ?? 0.2;
      const inputSize = settings.personInputSize ?? YOLOX_DEFAULT_INPUT_SIZE;
      const threads = settings.personOnnxThreads ?? 2;
      const staffCropMargin = settings.personStaffCropMargin ?? 0.05;
      const zones = configuredZones(settings);
      const staffZone = zones.find((zone) => zone.zone === "staff");
      const modelName = modelNameFor(inputSize);
      const modelRef = yield* Ref.make<Model | undefined>(undefined);
      const readyLogged = yield* Ref.make(false);

      const loadOnce = (path: string) =>
        Effect.flatMap(Ref.get(modelRef), (cached) =>
          cached === undefined
            ? loadModel(path, threads).pipe(Effect.tap((model) => Ref.set(modelRef, model)))
            : Effect.succeed(cached),
        );

      const staffCropOf = (shape: ZoneShape, frameWidth: number, frameHeight: number) => {
        const box = boundingBox(shape, frameWidth, frameHeight);
        const marginX = staffCropMargin * frameWidth;
        const marginY = staffCropMargin * frameHeight;
        return expandPixelBox(box, marginX, marginY, frameWidth, frameHeight);
      };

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
          const full = yield* runModelOnJpeg(model, frameJpeg, minConfidence, inputSize);
          let boxes: ReadonlyArray<PersonBox> = full.boxes;
          let inferenceMs = (yield* Clock.currentTimeMillis) - started;

          const needsStaffPass =
            staffZone !== undefined &&
            isAlertCandidate(zones, boxes, minConfidence, staffMinConfidence);
          if (needsStaffPass) {
            const crop = staffCropOf(staffZone.shape, full.width, full.height);
            const cropJpeg = yield* extractCropJpeg(frameJpeg, crop);
            const passStarted = yield* Clock.currentTimeMillis;
            const cropped = yield* runModelOnJpeg(model, cropJpeg, minConfidence, inputSize);
            inferenceMs += (yield* Clock.currentTimeMillis) - passStarted;
            const mapped = cropBoxesToFrame(cropped.boxes, crop, full.width, full.height);
            boxes = [...boxes, ...mapped];
          }

          yield* Effect.logInfo({
            event: "person_detector_frame",
            model: modelName,
            inference_ms: inferenceMs,
            staff_crop_pass: needsStaffPass,
          });

          if (!(yield* Ref.getAndSet(readyLogged, true))) {
            yield* Effect.logInfo({
              event: "person_detector_ready",
              model: modelName,
              licence: MODEL_LICENCE,
              path: modelPath,
              input_size: inputSize,
              onnx_threads: threads,
              inference_ms: inferenceMs,
            });
          }

          return boxes;
        });

      return { detect, modelName };
    }),
  );
