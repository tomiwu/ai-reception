import type { FaceBox } from "./faceBlur.ts";
import { nms } from "./nms.ts";

// OpenCV Zoo YuNet (2023mar) has anchor-free heads at three strides.
// Each stride has the outputs cls_<s>, obj_<s>, bbox_<s> and kps_<s>.
const STRIDES = [8, 16, 32] as const;
// Same value as the OpenCV FaceDetectorYN default.
const NMS_IOU = 0.3;

// A multiple of 32. The frame fits in this square, with black padding at the right and bottom.
export const YUNET_INPUT_SIZE = 640;

export const yunetOutputNames: ReadonlyArray<string> = ["cls", "obj", "bbox"].flatMap((head) =>
  STRIDES.map((stride) => `${head}_${stride}`),
);

export type YunetDecodeOptions = {
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly minConfidence: number;
};

// RGB bytes (HWC) to the YuNet input: BGR planes (CHW), values 0-255, as OpenCV blobFromImage.
export const yunetInput = (rgb: Uint8Array): Float32Array => {
  const plane = YUNET_INPUT_SIZE * YUNET_INPUT_SIZE;
  const tensor = new Float32Array(3 * plane);
  for (let pixel = 0; pixel < plane; pixel++) {
    tensor[pixel] = rgb[pixel * 3 + 2] ?? 0;
    tensor[plane + pixel] = rgb[pixel * 3 + 1] ?? 0;
    tensor[2 * plane + pixel] = rgb[pixel * 3] ?? 0;
  }
  return tensor;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

// Gives face boxes in normalised 0-1 frame coordinates. The decode is the same as in
// OpenCV FaceDetectorYN: score = sqrt(cls * obj), box centre = (cell + offset) * stride,
// box size = exp(log size) * stride.
// Gives undefined when an output is missing or does not have the shape for the input size.
export const decodeYunet = (
  outputs: Readonly<Record<string, Float32Array | undefined>>,
  options: YunetDecodeOptions,
): ReadonlyArray<FaceBox> | undefined => {
  const scale = Math.min(
    YUNET_INPUT_SIZE / options.imageWidth,
    YUNET_INPUT_SIZE / options.imageHeight,
  );
  const toWidth = (pixels: number) => pixels / scale / options.imageWidth;
  const toHeight = (pixels: number) => pixels / scale / options.imageHeight;
  const faces: Array<FaceBox> = [];
  for (const stride of STRIDES) {
    const cells = YUNET_INPUT_SIZE / stride;
    const count = cells * cells;
    const cls = outputs[`cls_${stride}`];
    const obj = outputs[`obj_${stride}`];
    const bbox = outputs[`bbox_${stride}`];
    if (cls?.length !== count || obj?.length !== count || bbox?.length !== count * 4) {
      return undefined;
    }
    for (let cell = 0; cell < count; cell++) {
      const confidence = Math.sqrt(clamp01(cls[cell] ?? 0) * clamp01(obj[cell] ?? 0));
      if (confidence < options.minConfidence) {
        continue;
      }
      const centreX = ((cell % cells) + (bbox[cell * 4] ?? 0)) * stride;
      const centreY = (Math.floor(cell / cells) + (bbox[cell * 4 + 1] ?? 0)) * stride;
      const w = Math.exp(bbox[cell * 4 + 2] ?? 0) * stride;
      const h = Math.exp(bbox[cell * 4 + 3] ?? 0) * stride;
      faces.push({
        x: toWidth(centreX - w / 2),
        y: toHeight(centreY - h / 2),
        w: toWidth(w),
        h: toHeight(h),
        confidence,
      });
    }
  }
  return nms(faces, NMS_IOU);
};
