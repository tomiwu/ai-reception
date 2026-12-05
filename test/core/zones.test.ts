import { describe, expect, it } from "vitest";
import {
  boundingBox,
  boxOverlapsZone,
  encodeZoneShape,
  parseZoneShape,
  pointInZone,
  polygonMask,
  type ZoneShape,
} from "../../src/core/zones.ts";

describe("parseZoneShape", () => {
  it("parses a valid rectangle", () => {
    const result = parseZoneShape("rect:0.30,0.55,0.45,0.45");
    expect(result).toEqual({
      _tag: "Ok",
      shape: { _tag: "Rect", x: 0.3, y: 0.55, w: 0.45, h: 0.45 },
    });
  });

  it("parses a valid polygon", () => {
    const result = parseZoneShape("poly:0.1,0.1;0.5,0.1;0.3,0.6");
    expect(result._tag).toBe("Ok");
    if (result._tag !== "Ok") {
      return;
    }
    expect(result.shape._tag).toBe("Polygon");
    if (result.shape._tag !== "Polygon") {
      return;
    }
    expect(result.shape.points).toHaveLength(3);
  });

  it("round-trips through encode", () => {
    const samples = ["rect:0.1,0.2,0.3,0.4", "poly:0.1,0.2;0.4,0.2;0.2,0.5"];
    for (const text of samples) {
      const parsed = parseZoneShape(text);
      expect(parsed._tag).toBe("Ok");
      if (parsed._tag !== "Ok") {
        return;
      }
      expect(encodeZoneShape(parsed.shape)).toBe(text);
    }
  });

  const badCases: ReadonlyArray<{ readonly text: string; readonly hint: string }> = [
    { text: "", hint: "empty" },
    { text: "rect:1.1,0,0.5,0.5", hint: "x out of range" },
    { text: "rect:0,0,0,0.5", hint: "zero width" },
    { text: "rect:0,0,0.5", hint: "missing number" },
    { text: "circle:0,0,0.5", hint: "unknown prefix" },
    { text: "poly:0,0;1,0", hint: "two points" },
    { text: "poly:0,0;1,0;0,0", hint: "degenerate" },
    { text: "poly:0,0;1,1.1;0.5,0.5", hint: "y out of range" },
    { text: "rect:0x1,0,0.5,0.5", hint: "hex number" },
    { text: "poly:0,0;;1,0;0,1", hint: "empty point" },
    { text: "poly:0,0;1,0;0,1;", hint: "trailing separator" },
  ];

  it.each(badCases)("rejects $hint", ({ text }) => {
    const result = parseZoneShape(text);
    expect(result._tag).toBe("Err");
  });
});

describe("boundingBox", () => {
  const rect: ZoneShape = { _tag: "Rect", x: 0.25, y: 0.5, w: 0.5, h: 0.25 };

  it("rounds and keeps a rectangle inside the image", () => {
    expect(boundingBox(rect, 100, 80)).toEqual({
      left: 25,
      top: 40,
      width: 50,
      height: 20,
    });
  });

  it("adds a margin on each side and cuts it at the image edges", () => {
    expect(boundingBox(rect, 100, 80, 0.1)).toEqual({ left: 15, top: 32, width: 70, height: 36 });
    const polygon: ZoneShape = {
      _tag: "Polygon",
      points: [
        { x: 0.05, y: 0.2 },
        { x: 0.5, y: 0.2 },
        { x: 0.3, y: 0.6 },
      ],
    };
    expect(boundingBox(polygon, 100, 100, 0.1)).toEqual({
      left: 0,
      top: 10,
      width: 60,
      height: 60,
    });
  });

  it("clamps when the box would extend past the image edge", () => {
    const wide: ZoneShape = { _tag: "Rect", x: 0.9, y: 0.9, w: 0.2, h: 0.2 };
    const box = boundingBox(wide, 100, 100);
    expect(box.left + box.width).toBeLessThanOrEqual(100);
    expect(box.top + box.height).toBeLessThanOrEqual(100);
    expect(box.width).toBeGreaterThanOrEqual(1);
    expect(box.height).toBeGreaterThanOrEqual(1);
  });

  it("clamps a box that starts outside the image", () => {
    const shape: ZoneShape = { _tag: "Rect", x: -0.2, y: -0.2, w: 0.4, h: 0.4 };
    expect(boundingBox(shape, 10, 10)).toEqual({
      left: 0,
      top: 0,
      width: 2,
      height: 2,
    });
  });

  it("keeps one pixel when the shape rounds onto the far edge", () => {
    const shape: ZoneShape = { _tag: "Rect", x: 0.996, y: 0.996, w: 0.004, h: 0.004 };
    expect(boundingBox(shape, 100, 100)).toEqual({
      left: 99,
      top: 99,
      width: 1,
      height: 1,
    });
  });

  it("rounds both edges so the far pixel stays in the box", () => {
    const shape: ZoneShape = { _tag: "Rect", x: 0.14, y: 0.14, w: 0.14, h: 0.14 };
    expect(boundingBox(shape, 10, 10)).toEqual({
      left: 1,
      top: 1,
      width: 2,
      height: 2,
    });
  });

  it("uses vertex bounds for a polygon", () => {
    const poly: ZoneShape = {
      _tag: "Polygon",
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.6, y: 0.2 },
        { x: 0.4, y: 0.7 },
      ],
    };
    expect(boundingBox(poly, 200, 100)).toEqual({
      left: 20,
      top: 20,
      width: 100,
      height: 50,
    });
  });
});

describe("pointInZone", () => {
  const rect: ZoneShape = { _tag: "Rect", x: 0.2, y: 0.2, w: 0.5, h: 0.5 };

  it.each([
    { x: 0.45, y: 0.45, inside: true, label: "inside" },
    { x: 0.2, y: 0.3, inside: true, label: "on left edge" },
    { x: 0.7, y: 0.4, inside: true, label: "on right edge" },
    { x: 0.1, y: 0.3, inside: false, label: "outside" },
  ])("rectangle $label", ({ x, y, inside }) => {
    expect(pointInZone(rect, x, y)).toBe(inside);
  });

  const triangle: ZoneShape = {
    _tag: "Polygon",
    points: [
      { x: 0.5, y: 0.0 },
      { x: 1.0, y: 1.0 },
      { x: 0.0, y: 1.0 },
    ],
  };

  it.each([
    { x: 0.5, y: 0.8, inside: true, label: "inside polygon" },
    { x: 0.9, y: 0.1, inside: false, label: "outside polygon" },
    { x: 0.25, y: 0.5, inside: true, label: "on left polygon edge" },
    { x: 0.75, y: 0.5, inside: false, label: "on right polygon edge" },
  ])("$label", ({ x, y, inside }) => {
    expect(pointInZone(triangle, x, y)).toBe(inside);
  });
});

describe("polygonMask", () => {
  const imageWidth = 10;
  const imageHeight = 10;

  const maskTable: ReadonlyArray<{
    readonly shape: ZoneShape;
    readonly box: {
      readonly left: number;
      readonly top: number;
      readonly width: number;
      readonly height: number;
    };
    readonly checks: ReadonlyArray<{
      readonly col: number;
      readonly row: number;
      readonly inside: boolean;
    }>;
  }> = [
    {
      shape: { _tag: "Rect", x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
      box: { left: 2, top: 2, width: 6, height: 6 },
      checks: [
        { col: 0, row: 0, inside: true },
        { col: 5, row: 5, inside: true },
      ],
    },
    {
      shape: { _tag: "Rect", x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
      box: { left: 0, top: 0, width: 10, height: 10 },
      checks: [
        { col: 5, row: 5, inside: true },
        { col: 0, row: 0, inside: false },
      ],
    },
    {
      shape: {
        _tag: "Polygon",
        points: [
          { x: 0.2, y: 0.2 },
          { x: 0.8, y: 0.2 },
          { x: 0.8, y: 0.8 },
          { x: 0.2, y: 0.8 },
          { x: 0.2, y: 0.2 },
          { x: 0.8, y: 0.2 },
          { x: 0.8, y: 0.8 },
          { x: 0.2, y: 0.8 },
        ],
      },
      box: { left: 0, top: 0, width: 10, height: 10 },
      checks: [{ col: 5, row: 5, inside: false }],
    },
    {
      shape: {
        _tag: "Polygon",
        points: [
          { x: 0.5, y: 0.0 },
          { x: 1.0, y: 1.0 },
          { x: 0.0, y: 1.0 },
        ],
      },
      box: { left: 0, top: 0, width: 10, height: 10 },
      checks: [
        { col: 5, row: 8, inside: true },
        { col: 8, row: 1, inside: false },
        { col: 1, row: 9, inside: true },
      ],
    },
  ];

  it.each(maskTable)("matches expected inside pixels", ({ shape, box, checks }) => {
    const mask = polygonMask(shape, box, imageWidth, imageHeight);
    for (const check of checks) {
      const value = mask[check.row * box.width + check.col];
      expect(value === 1).toBe(check.inside);
    }
  });
});

describe("boxOverlapsZone", () => {
  const rect: ZoneShape = { _tag: "Rect", x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
  // A thin band across the image. Its corners are far from the boxes.
  const band: ZoneShape = {
    _tag: "Polygon",
    points: [
      { x: 0, y: 0.4 },
      { x: 1, y: 0.4 },
      { x: 1, y: 0.5 },
      { x: 0, y: 0.5 },
    ],
  };

  it.each([
    { shape: rect, box: { x: 0.6, y: 0.6, w: 0.3, h: 0.3 }, overlaps: true, label: "rect corner" },
    { shape: rect, box: { x: 0.7, y: 0.3, w: 0.1, h: 0.1 }, overlaps: false, label: "rect touch" },
    { shape: band, box: { x: 0.4, y: 0.42, w: 0.1, h: 0.05 }, overlaps: true, label: "in band" },
    // No box corner, box centre or polygon corner is in the other shape. Only the edges cross.
    { shape: band, box: { x: 0.4, y: 0.3, w: 0.1, h: 0.7 }, overlaps: true, label: "edges cross" },
    { shape: band, box: { x: 0.4, y: 0.6, w: 0.1, h: 0.3 }, overlaps: false, label: "below band" },
  ])("$label", ({ shape, box, overlaps }) => {
    expect(boxOverlapsZone(shape, box)).toBe(overlaps);
  });
});
