import { nms } from "./nms.ts";
import type { PersonBox } from "./personFilter.ts";

// YOLOX ONNX export without decode_in_inference: one row per grid cell,
// [x offset, y offset, log w, log h, objectness, 80 COCO class scores].
const STRIDES = [8, 16, 32] as const;
const ROW_LENGTH = 85;
const PERSON_CLASS = 0;
const NMS_IOU = 0.45;

export const YOLOX_DEFAULT_INPUT_SIZE = 640;

// YOLOX pads the resized image at the right and bottom with grey 114.
export const YOLOX_PAD = 114;

export type YoloxDecodeOptions = {
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly minConfidence: number;
  readonly inputSize?: number | undefined;
};

const gridRowCount = (inputSize: number): number =>
  STRIDES.reduce((total, stride) => {
    const cells = inputSize / stride;
    return total + cells * cells;
  }, 0);

// RGB bytes (HWC) to the YOLOX input: BGR planes (CHW), values 0-255, no normalisation.
export const yoloxInput = (rgb: Uint8Array, inputSize: number): Float32Array => {
  const plane = inputSize * inputSize;
  const tensor = new Float32Array(3 * plane);
  for (let pixel = 0; pixel < plane; pixel++) {
    tensor[pixel] = rgb[pixel * 3 + 2] ?? 0;
    tensor[plane + pixel] = rgb[pixel * 3 + 1] ?? 0;
    tensor[2 * plane + pixel] = rgb[pixel * 3] ?? 0;
  }
  return tensor;
};

// Gives person boxes in normalised 0-1 frame coordinates.
// Gives undefined when the output does not have the YOLOX shape for the input size.
export const decodeYolox = (
  rows: Float32Array,
  options: YoloxDecodeOptions,
): ReadonlyArray<PersonBox> | undefined => {
  const inputSize = options.inputSize ?? YOLOX_DEFAULT_INPUT_SIZE;
  const grids = STRIDES.map((stride) => ({ stride, cells: inputSize / stride }));
  const rowCount = gridRowCount(inputSize);
  if (rows.length !== rowCount * ROW_LENGTH) {
    return undefined;
  }
  const scale = Math.min(inputSize / options.imageWidth, inputSize / options.imageHeight);
  const toWidth = (pixels: number) => pixels / scale / options.imageWidth;
  const toHeight = (pixels: number) => pixels / scale / options.imageHeight;
  const boxes: Array<PersonBox> = [];
  let offset = 0;
  for (const { stride, cells } of grids) {
    for (let gridY = 0; gridY < cells; gridY++) {
      for (let gridX = 0; gridX < cells; gridX++, offset += ROW_LENGTH) {
        const confidence = (rows[offset + 4] ?? 0) * (rows[offset + 5 + PERSON_CLASS] ?? 0);
        if (confidence < options.minConfidence) {
          continue;
        }
        const w = Math.exp(rows[offset + 2] ?? 0) * stride;
        const h = Math.exp(rows[offset + 3] ?? 0) * stride;
        const centreX = ((rows[offset] ?? 0) + gridX) * stride;
        const centreY = ((rows[offset + 1] ?? 0) + gridY) * stride;
        boxes.push({
          x: toWidth(centreX - w / 2),
          y: toHeight(centreY - h / 2),
          w: toWidth(w),
          h: toHeight(h),
          confidence,
        });
      }
    }
  }
  return nms(boxes, NMS_IOU);
};
