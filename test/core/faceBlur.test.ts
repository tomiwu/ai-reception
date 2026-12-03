import { describe, expect, it } from "vitest";
import { blurRegions, expandNormalizedBox, toPixelBox } from "../../src/core/faceBlur.ts";

describe("face blur regions", () => {
  it("expands a box by twenty percent margin", () => {
    const expanded = expandNormalizedBox({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 });
    expect(expanded.x).toBeCloseTo(0.36, 5);
    expect(expanded.y).toBeCloseTo(0.36, 5);
    expect(expanded.w).toBeCloseTo(0.28, 5);
    expect(expanded.h).toBeCloseTo(0.28, 5);
  });

  it("adds a head fallback when a person has no face", () => {
    const regions = blurRegions([], [{ x: 0.2, y: 0.3, w: 0.15, h: 0.5, confidence: 0.9 }], 0.5);
    expect(regions).toHaveLength(1);
    expect(regions[0]?.h).toBeCloseTo(0.28, 5);
  });

  it("adds no head fallback when a face is in the person box or the person is weak", () => {
    const face = { x: 0.22, y: 0.32, w: 0.05, h: 0.05, confidence: 0.9 };
    const persons = [
      { x: 0.2, y: 0.3, w: 0.15, h: 0.5, confidence: 0.9 },
      { x: 0.6, y: 0.3, w: 0.15, h: 0.5, confidence: 0.3 },
    ];
    expect(blurRegions([face], persons, 0.5)).toHaveLength(1);
  });
});

describe("toPixelBox", () => {
  it("gives the pixel box that covers the normalised box", () => {
    expect(toPixelBox({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, 200, 100)).toEqual({
      left: 50,
      top: 50,
      width: 100,
      height: 25,
    });
  });

  it("clips the box at the image edge", () => {
    expect(toPixelBox({ x: 0.9, y: -0.1, w: 0.5, h: 0.3 }, 100, 100)).toEqual({
      left: 90,
      top: 0,
      width: 10,
      height: 20,
    });
  });

  it("gives undefined for a box with no pixels in the image", () => {
    expect(toPixelBox({ x: 1, y: 0.2, w: 0, h: 0.2 }, 100, 100)).toBeUndefined();
    expect(toPixelBox({ x: 0.2, y: 1.2, w: 0.2, h: 0.2 }, 100, 100)).toBeUndefined();
  });
});
