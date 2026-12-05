import { describe, expect, it } from "vitest";
import {
  detectorMinConfidence,
  personsInZone,
  staffPersonsInZone,
} from "../../src/core/personFilter.ts";
import { decodeYolox, yoloxInput } from "../../src/core/yolox.ts";
import type { ZoneShape } from "../../src/core/zones.ts";

const INPUT_416 = 416;

const ROW = 85;
// 52 * 52 + 26 * 26 + 13 * 13 grid cells for a 416 input.
const ROWS = 3549;
// First cell of the stride 32 grid.
const STRIDE_32_START = 52 * 52 + 26 * 26;

type Cell = {
  readonly row: number;
  readonly dx: number;
  readonly dy: number;
  readonly logW: number;
  readonly logH: number;
  readonly objectness: number;
  readonly person: number;
};

const output = (cells: ReadonlyArray<Cell>): Float32Array => {
  const rows = new Float32Array(ROWS * ROW);
  for (const cell of cells) {
    rows.set(
      [cell.dx, cell.dy, cell.logW, cell.logH, cell.objectness, cell.person],
      cell.row * ROW,
    );
  }
  return rows;
};

// Grid cell (6, 3) at stride 32: centre (208, 112) px, size 64 x 64 px in the 416 input.
const cell = (overrides: Partial<Cell> = {}): Cell => ({
  row: STRIDE_32_START + 3 * 13 + 6,
  dx: 0.5,
  dy: 0.5,
  logW: Math.log(2),
  logH: Math.log(2),
  objectness: 0.9,
  person: 0.9,
  ...overrides,
});

describe("decodeYolox", () => {
  // An 832 x 416 frame is scaled by 0.5 into the 416 input, with grey below it.
  const options = {
    imageWidth: 832,
    imageHeight: 416,
    minConfidence: 0.5,
    inputSize: INPUT_416,
  };

  it("gives a person box in normalised frame coordinates", () => {
    const boxes = decodeYolox(output([cell()]), options);
    expect(boxes).toHaveLength(1);
    const box = boxes?.[0];
    expect(box?.confidence).toBeCloseTo(0.81);
    expect(box?.x).toBeCloseTo((208 - 32) / 0.5 / 832);
    expect(box?.y).toBeCloseTo((112 - 32) / 0.5 / 416);
    expect(box?.w).toBeCloseTo(64 / 0.5 / 832);
    expect(box?.h).toBeCloseTo(64 / 0.5 / 416);
  });

  it("ignores a box under the minimum confidence", () => {
    expect(decodeYolox(output([cell({ objectness: 0.6, person: 0.6 })]), options)).toEqual([]);
  });

  it("keeps only the strongest of two boxes on the same person", () => {
    const boxes = decodeYolox(
      output([cell(), cell({ row: STRIDE_32_START + 3 * 13 + 6 - 1, dx: 1.45, person: 0.7 })]),
      options,
    );
    expect(boxes?.map((box) => box.confidence.toFixed(2))).toEqual(["0.81"]);
  });

  it("keeps two boxes that do not overlap", () => {
    const boxes = decodeYolox(output([cell(), cell({ row: STRIDE_32_START })]), options);
    expect(boxes).toHaveLength(2);
  });

  it("gives undefined for an output of a different model", () => {
    expect(decodeYolox(new Float32Array(10 * ROW), options)).toBeUndefined();
  });

  it("expects the YOLOX-S 640 output when no input size is set", () => {
    const { inputSize: _, ...defaults } = options;
    // 80 * 80 + 40 * 40 + 20 * 20 grid cells for a 640 input.
    expect(decodeYolox(new Float32Array(8400 * ROW), defaults)).toEqual([]);
    expect(decodeYolox(output([cell()]), defaults)).toBeUndefined();
  });

  it("keeps a low-score staff box at the detector threshold", () => {
    // Score 0.5 * 0.6 = 0.3: under the guest threshold 0.5, over the staff threshold 0.2.
    const rows = output([cell({ objectness: 0.5, person: 0.6 })]);
    const zone: ZoneShape = { _tag: "Rect", x: 0, y: 0, w: 1, h: 1 };
    const boxes =
      decodeYolox(rows, { ...options, minConfidence: detectorMinConfidence(0.5, 0.2) }) ?? [];
    expect(staffPersonsInZone(boxes, zone, 0.2)).toBe(1);
    expect(personsInZone(boxes, zone, 0.5)).toBe(0);
  });
});

describe("yoloxInput", () => {
  it("gives BGR planes with values 0-255", () => {
    const plane = INPUT_416 * INPUT_416;
    const rgb = new Uint8Array(plane * 3);
    rgb.set([10, 20, 30], 0);
    const tensor = yoloxInput(rgb, INPUT_416);
    expect(tensor).toHaveLength(3 * plane);
    expect([tensor[0], tensor[plane], tensor[2 * plane]]).toEqual([30, 20, 10]);
  });
});
