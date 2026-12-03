import type { FaceBox } from "./faceBlur.ts";

export const YUNET_INPUT_SIZE = 320;

const DETECTION_FIELDS = 15;
const SCORE_INDEX = 14;

export type YunetDecodeOptions = {
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly minConfidence: number;
};

// RGB bytes (HWC) at YUNET_INPUT_SIZE to NCHW float32, values 0-255 (YuNet uses RGB).
export const yunetInput = (rgb: Uint8Array): Float32Array => {
  const plane = YUNET_INPUT_SIZE * YUNET_INPUT_SIZE;
  const tensor = new Float32Array(3 * plane);
  for (let pixel = 0; pixel < plane; pixel++) {
    tensor[pixel] = rgb[pixel * 3] ?? 0;
    tensor[plane + pixel] = rgb[pixel * 3 + 1] ?? 0;
    tensor[2 * plane + pixel] = rgb[pixel * 3 + 2] ?? 0;
  }
  return tensor;
};

// Output shape is 1 x N x 15. Each row is x,y,w,h, five landmarks, score (OpenCV YuNet).
export const decodeYunet = (
  rows: Float32Array,
  detectionCount: number,
  options: YunetDecodeOptions,
): ReadonlyArray<FaceBox> | undefined => {
  if (detectionCount < 0 || rows.length !== detectionCount * DETECTION_FIELDS) {
    return undefined;
  }
  // The runtime resizes the frame to 320x320 with fit fill, as in OpenCV blobFromImage.
  const toNormX = (modelX: number): number => clamp01(modelX / YUNET_INPUT_SIZE);
  const toNormY = (modelY: number): number => clamp01(modelY / YUNET_INPUT_SIZE);
  const toNormW = (modelW: number): number => clamp01(modelW / YUNET_INPUT_SIZE);
  const toNormH = (modelH: number): number => clamp01(modelH / YUNET_INPUT_SIZE);

  const faces: Array<FaceBox> = [];
  for (let index = 0; index < detectionCount; index++) {
    const offset = index * DETECTION_FIELDS;
    const score = rows[offset + SCORE_INDEX] ?? 0;
    if (score < options.minConfidence) {
      continue;
    }
    const x = rows[offset] ?? 0;
    const y = rows[offset + 1] ?? 0;
    const w = rows[offset + 2] ?? 0;
    const h = rows[offset + 3] ?? 0;
    if (w <= 0 || h <= 0) {
      continue;
    }
    faces.push({
      x: toNormX(x),
      y: toNormY(y),
      w: toNormW(w),
      h: toNormH(h),
      confidence: score,
    });
  }
  return faces;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
