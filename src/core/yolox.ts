import type { PersonBox } from "./personFilter.ts";

// YOLOX ONNX export without decode_in_inference: one row per grid cell,
// [x offset, y offset, log w, log h, objectness, 80 COCO class scores].
const STRIDES = [8, 16, 32] as const;
const ROW_LENGTH = 85;
const PERSON_CLASS = 0;
const NMS_IOU = 0.45;

export const YOLOX_INPUT_SIZE = 416;

// YOLOX pads the resized image at the right and bottom with grey 114.
export const YOLOX_PAD = 114;

export type YoloxDecodeOptions = {
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly minConfidence: number;
};

// RGB bytes (HWC) to the YOLOX input: BGR planes (CHW), values 0-255, no normalisation.
export const yoloxInput = (rgb: Uint8Array): Float32Array => {
  const plane = YOLOX_INPUT_SIZE * YOLOX_INPUT_SIZE;
  const tensor = new Float32Array(3 * plane);
  for (let pixel = 0; pixel < plane; pixel++) {
    tensor[pixel] = rgb[pixel * 3 + 2] ?? 0;
    tensor[plane + pixel] = rgb[pixel * 3 + 1] ?? 0;
    tensor[2 * plane + pixel] = rgb[pixel * 3] ?? 0;
  }
  return tensor;
};

const iou = (left: PersonBox, right: PersonBox): number => {
  const width = Math.min(left.x + left.w, right.x + right.w) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y);
  const inter = Math.max(0, width) * Math.max(0, height);
  const union = left.w * left.h + right.w * right.h - inter;
  return union <= 0 ? 0 : inter / union;
};

const nms = (boxes: ReadonlyArray<PersonBox>): ReadonlyArray<PersonBox> => {
  const kept: Array<PersonBox> = [];
  for (const candidate of [...boxes].sort((left, right) => right.confidence - left.confidence)) {
    if (kept.every((box) => iou(candidate, box) < NMS_IOU)) {
      kept.push(candidate);
    }
  }
  return kept;
};

// Gives person boxes in normalised 0-1 frame coordinates.
// Gives undefined when the output does not have the YOLOX shape for the input size.
export const decodeYolox = (
  rows: Float32Array,
  options: YoloxDecodeOptions,
): ReadonlyArray<PersonBox> | undefined => {
  const grids = STRIDES.map((stride) => ({ stride, cells: YOLOX_INPUT_SIZE / stride }));
  const rowCount = grids.reduce((total, grid) => total + grid.cells * grid.cells, 0);
  if (rows.length !== rowCount * ROW_LENGTH) {
    return undefined;
  }
  const scale = Math.min(
    YOLOX_INPUT_SIZE / options.imageWidth,
    YOLOX_INPUT_SIZE / options.imageHeight,
  );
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
  return nms(boxes);
};
