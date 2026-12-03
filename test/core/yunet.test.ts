import { describe, expect, it } from "vitest";
import {
  decodeYunet,
  YUNET_INPUT_SIZE,
  yunetInput,
  yunetOutputNames,
} from "../../src/core/yunet.ts";

type Cell = {
  readonly stride: 8 | 16 | 32;
  readonly gridX: number;
  readonly gridY: number;
  readonly dx: number;
  readonly dy: number;
  readonly logW: number;
  readonly logH: number;
  readonly cls: number;
  readonly obj: number;
};

const outputs = (cells: ReadonlyArray<Cell>): Record<string, Float32Array> => {
  const result: Record<string, Float32Array> = {};
  for (const stride of [8, 16, 32]) {
    const count = (YUNET_INPUT_SIZE / stride) ** 2;
    result[`cls_${stride}`] = new Float32Array(count);
    result[`obj_${stride}`] = new Float32Array(count);
    result[`bbox_${stride}`] = new Float32Array(count * 4);
  }
  for (const cell of cells) {
    const index = cell.gridY * (YUNET_INPUT_SIZE / cell.stride) + cell.gridX;
    result[`cls_${cell.stride}`]?.set([cell.cls], index);
    result[`obj_${cell.stride}`]?.set([cell.obj], index);
    result[`bbox_${cell.stride}`]?.set([cell.dx, cell.dy, cell.logW, cell.logH], index * 4);
  }
  return result;
};

// Cell (5, 2) at stride 32: centre (176, 80) px, size 64 x 64 px in the 640 input.
const cell = (overrides: Partial<Cell> = {}): Cell => ({
  stride: 32,
  gridX: 5,
  gridY: 2,
  dx: 0.5,
  dy: 0.5,
  logW: Math.log(2),
  logH: Math.log(2),
  cls: 0.81,
  obj: 1,
  ...overrides,
});

const square = { imageWidth: 640, imageHeight: 640, minConfidence: 0.6 };

describe("decodeYunet", () => {
  it("names the score and box outputs for each stride", () => {
    expect(yunetOutputNames).toEqual([
      "cls_8",
      "cls_16",
      "cls_32",
      "obj_8",
      "obj_16",
      "obj_32",
      "bbox_8",
      "bbox_16",
      "bbox_32",
    ]);
  });

  it("decodes a face box in normalised frame coordinates", () => {
    const faces = decodeYunet(outputs([cell()]), square);
    expect(faces).toHaveLength(1);
    const face = faces?.[0];
    expect(face?.x).toBeCloseTo(144 / 640, 5);
    expect(face?.y).toBeCloseTo(48 / 640, 5);
    expect(face?.w).toBeCloseTo(64 / 640, 5);
    expect(face?.h).toBeCloseTo(64 / 640, 5);
    // sqrt(0.81 * 1)
    expect(face?.confidence).toBeCloseTo(0.9, 5);
  });

  it("maps a letterboxed wide frame back to frame coordinates", () => {
    // 1280 x 720 is scaled by 0.5 to 640 x 360, with padding at the bottom.
    const face = decodeYunet(outputs([cell()]), {
      imageWidth: 1280,
      imageHeight: 720,
      minConfidence: 0.6,
    })?.[0];
    expect(face?.x).toBeCloseTo(144 / 640, 5);
    expect(face?.y).toBeCloseTo(48 / 360, 5);
    expect(face?.h).toBeCloseTo(64 / 360, 5);
  });

  it("drops a box below the minimum confidence", () => {
    expect(decodeYunet(outputs([cell({ cls: 0.25 })]), square)).toEqual([]);
  });

  it("keeps one box for overlapping detections of one face", () => {
    const faces = decodeYunet(
      outputs([cell(), cell({ stride: 16, gridX: 10, gridY: 4, dx: 1, dy: 1, logW: Math.log(4) })]),
      square,
    );
    expect(faces).toHaveLength(1);
  });

  it("gives undefined when an output is missing or has the wrong size", () => {
    const { cls_8: _, ...missing } = outputs([]);
    expect(decodeYunet(missing, square)).toBeUndefined();
    expect(decodeYunet({ ...outputs([]), obj_16: new Float32Array(3) }, square)).toBeUndefined();
  });
});

describe("yunetInput", () => {
  it("gives BGR planes from RGB pixels", () => {
    const rgb = new Uint8Array(YUNET_INPUT_SIZE * YUNET_INPUT_SIZE * 3);
    rgb.set([10, 20, 30]);
    const tensor = yunetInput(rgb);
    const plane = YUNET_INPUT_SIZE * YUNET_INPUT_SIZE;
    expect([tensor[0], tensor[plane], tensor[2 * plane]]).toEqual([30, 20, 10]);
  });
});
