import { access } from "node:fs/promises";
import * as ort from "onnxruntime-node";
import { Clock, Effect, Layer } from "effect";
import { SettingsConfig } from "../config/Config.ts";
import type { PersonBox } from "../core/personFilter.ts";
import { PersonDetector, PersonDetectorError } from "./PersonDetector.ts";

const INPUT_SIZE = 416;
const PERSON_CLASS = 0;
const MODEL_NAME = "yolox-nano-onnx";
const MODEL_LICENCE = "Apache-2.0";
const WARN_INTERVAL_MS = 60_000;

const mean = [0.485, 0.456, 0.406] as const;
const std = [0.229, 0.224, 0.225] as const;

type OrtSession = ort.InferenceSession;

type SessionState = {
  readonly session: OrtSession;
  readonly inputName: string;
};

let sessionPromise: Promise<SessionState> | undefined;

const iou = (left: PersonBox, right: PersonBox): number => {
  const x1 = Math.max(left.x, right.x);
  const y1 = Math.max(left.y, right.y);
  const x2 = Math.min(left.x + left.w, right.x + right.w);
  const y2 = Math.min(left.y + left.h, right.y + right.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = left.w * left.h + right.w * right.h - inter;
  return union <= 0 ? 0 : inter / union;
};

const nms = (boxes: ReadonlyArray<PersonBox>, threshold: number): ReadonlyArray<PersonBox> => {
  const sorted = [...boxes].sort((left, right) => right.confidence - left.confidence);
  const kept: PersonBox[] = [];
  for (const candidate of sorted) {
    if (kept.every((box) => iou(candidate, box) < threshold)) {
      kept.push(candidate);
    }
  }
  return kept;
};

const decodeYoloxOutput = (
  rows: Float32Array,
  count: number,
  width: number,
  height: number,
  minConfidence: number,
): ReadonlyArray<PersonBox> => {
  const boxes: PersonBox[] = [];
  const scale = Math.min(INPUT_SIZE / width, INPUT_SIZE / height);
  const padX = (INPUT_SIZE - width * scale) / 2;
  const padY = (INPUT_SIZE - height * scale) / 2;

  for (let index = 0; index < count; index++) {
    const offset = index * 85;
    const cx = rows[offset] ?? 0;
    const cy = rows[offset + 1] ?? 0;
    const w = rows[offset + 2] ?? 0;
    const h = rows[offset + 3] ?? 0;
    const objectness = rows[offset + 4] ?? 0;
    const personScore = (rows[offset + 5 + PERSON_CLASS] ?? 0) * objectness;
    if (personScore < minConfidence) {
      continue;
    }
    const xPx = (cx - w / 2 - padX) / scale;
    const yPx = (cy - h / 2 - padY) / scale;
    const wPx = w / scale;
    const hPx = h / scale;
    boxes.push({
      x: xPx / width,
      y: yPx / height,
      w: wPx / width,
      h: hPx / height,
      confidence: personScore,
    });
  }
  return nms(boxes, 0.45);
};

const loadSession = (modelPath: string): Effect.Effect<SessionState, PersonDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      if (sessionPromise === undefined) {
        sessionPromise = ort.InferenceSession.create(modelPath, {
          executionProviders: ["cpu"],
        }).then((session) => {
          const inputName = session.inputNames[0];
          if (inputName === undefined) {
            throw new Error("missing input");
          }
          return { session, inputName };
        });
      }
      return sessionPromise;
    },
    catch: (error) =>
      new PersonDetectorError({
        reason: error instanceof Error ? error.message : "onnx_load_failed",
      }),
  });

const runInference = (
  state: SessionState,
  jpeg: Uint8Array,
  minConfidence: number,
): Effect.Effect<ReadonlyArray<PersonBox>, PersonDetectorError> =>
  Effect.tryPromise({
    try: async () => {
      const sharp = (await import("sharp")).default;
      const { data } = await sharp(Buffer.from(jpeg))
        .resize(INPUT_SIZE, INPUT_SIZE, { fit: "contain", background: { r: 114, g: 114, b: 114 } })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const tensor = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
      for (let pixel = 0; pixel < INPUT_SIZE * INPUT_SIZE; pixel++) {
        const base = pixel * 3;
        for (let channel = 0; channel < 3; channel++) {
          const channelMean = mean[channel] ?? 0;
          const channelStd = std[channel] ?? 1;
          const value = (data[base + channel] ?? 0) / 255;
          tensor[channel * INPUT_SIZE * INPUT_SIZE + pixel] = (value - channelMean) / channelStd;
        }
      }

      const input = new ort.Tensor("float32", tensor, [1, 3, INPUT_SIZE, INPUT_SIZE]);
      const result = await state.session.run({ [state.inputName]: input });
      const output = result[state.session.outputNames[0] ?? ""];
      if (output === undefined || !(output.data instanceof Float32Array)) {
        throw new Error("onnx_bad_output");
      }
      const dims = output.dims;
      const count = dims.length === 3 ? (dims[1] ?? 0) : Math.floor(output.data.length / 85);
      const meta = await sharp(Buffer.from(jpeg)).metadata();
      const width = meta.width ?? INPUT_SIZE;
      const height = meta.height ?? INPUT_SIZE;
      return decodeYoloxOutput(output.data, count, width, height, minConfidence);
    },
    catch: (error) =>
      new PersonDetectorError({
        reason: error instanceof Error ? error.message : "onnx_inference_failed",
      }),
  });

export const makeOnnxPersonDetector = () =>
  Layer.effect(
    PersonDetector,
    Effect.gen(function* () {
      const settings = yield* SettingsConfig;
      const filterOn = settings.personFilter === "on";
      const modelPath = settings.personModelPath;
      let lastWarnAt: number | undefined;
      let firstSuccess = true;

      const detect = (frameJpeg: Uint8Array) =>
        Effect.gen(function* () {
          if (!filterOn) {
            return yield* Effect.fail(new PersonDetectorError({ reason: "person_filter_off" }));
          }
          if (modelPath === undefined) {
            return yield* Effect.fail(
              new PersonDetectorError({ reason: "person_model_path_missing" }),
            );
          }
          const now = yield* Clock.currentTimeMillis;
          const exists = yield* Effect.promise(async () => {
            try {
              await access(modelPath);
              return true;
            } catch {
              return false;
            }
          });
          if (!exists) {
            const shouldWarn = lastWarnAt === undefined || now - lastWarnAt >= WARN_INTERVAL_MS;
            if (shouldWarn) {
              lastWarnAt = now;
              yield* Effect.logWarning({
                event: "person_detector_unavailable",
                reason: "model_file_missing",
              });
            }
            return yield* Effect.fail(
              new PersonDetectorError({ reason: "person_model_file_missing" }),
            );
          }

          const started = now;
          const session = yield* loadSession(modelPath);
          const boxes = yield* runInference(
            session,
            frameJpeg,
            settings.personMinConfidence ?? 0.5,
          ).pipe(
            Effect.tapError(() =>
              Effect.gen(function* () {
                const warnNow = yield* Clock.currentTimeMillis;
                if (lastWarnAt === undefined || warnNow - lastWarnAt >= WARN_INTERVAL_MS) {
                  lastWarnAt = warnNow;
                  yield* Effect.logWarning({
                    event: "person_detector_unavailable",
                    reason: "inference_failed",
                  });
                }
              }),
            ),
          );

          if (firstSuccess) {
            firstSuccess = false;
            const inferenceMs = (yield* Clock.currentTimeMillis) - started;
            yield* Effect.logInfo({
              event: "person_detector_ready",
              model: MODEL_NAME,
              licence: MODEL_LICENCE,
              path: modelPath,
              inference_ms: inferenceMs,
            });
          }
          return boxes;
        });

      return { detect, modelName: MODEL_NAME };
    }),
  );
