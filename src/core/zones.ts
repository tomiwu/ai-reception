export type Zone = "guest" | "staff";

export type Rect = {
  readonly _tag: "Rect";
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

export type Polygon = {
  readonly _tag: "Polygon";
  readonly points: ReadonlyArray<{ readonly x: number; readonly y: number }>;
};

export type ZoneShape = Rect | Polygon;

export type ParseZoneShapeError = {
  readonly _tag: "ParseZoneShapeError";
  readonly message: string;
};

export type ParseZoneShapeResult =
  | { readonly _tag: "Ok"; readonly shape: ZoneShape }
  | { readonly _tag: "Err"; readonly error: ParseZoneShapeError };

export type PixelBox = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

const inUnit = (value: number): boolean => value >= 0 && value <= 1;

const parseNumbers = (text: string, count: number): ReadonlyArray<number> | undefined => {
  if (text === "") {
    return undefined;
  }
  const parts = text.split(",");
  if (parts.length !== count) {
    return undefined;
  }
  const out: number[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    const value = Number(trimmed);
    if (trimmed === "" || !Number.isFinite(value)) {
      return undefined;
    }
    out.push(value);
  }
  return out;
};

const polygonArea = (points: ReadonlyArray<{ readonly x: number; readonly y: number }>): number => {
  let sum = 0;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    if (a === undefined || b === undefined) {
      continue;
    }
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
};

export const parseZoneShape = (text: string): ParseZoneShapeResult => {
  const trimmed = text.trim();
  if (trimmed === "") {
    return {
      _tag: "Err",
      error: { _tag: "ParseZoneShapeError", message: "Zone shape is empty" },
    };
  }

  if (trimmed.startsWith("rect:")) {
    const body = trimmed.slice("rect:".length);
    const nums = parseNumbers(body, 4);
    if (nums === undefined) {
      return {
        _tag: "Err",
        error: { _tag: "ParseZoneShapeError", message: "Rectangle needs four numbers: x,y,w,h" },
      };
    }
    const x = nums[0];
    const y = nums[1];
    const w = nums[2];
    const h = nums[3];
    if (x === undefined || y === undefined || w === undefined || h === undefined) {
      return {
        _tag: "Err",
        error: { _tag: "ParseZoneShapeError", message: "Rectangle needs four numbers: x,y,w,h" },
      };
    }
    if (![x, y, w, h].every(inUnit) || w <= 0 || h <= 0) {
      return {
        _tag: "Err",
        error: {
          _tag: "ParseZoneShapeError",
          message: "Rectangle values must be in 0..1 with width and height above 0",
        },
      };
    }
    return { _tag: "Ok", shape: { _tag: "Rect", x, y, w, h } };
  }

  if (trimmed.startsWith("poly:")) {
    const body = trimmed.slice("poly:".length);
    const pointTexts = body
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part !== "");
    if (pointTexts.length < 3) {
      return {
        _tag: "Err",
        error: { _tag: "ParseZoneShapeError", message: "Polygon needs at least three points" },
      };
    }
    const points: Array<{ x: number; y: number }> = [];
    for (const pointText of pointTexts) {
      const pair = parseNumbers(pointText, 2);
      if (pair === undefined) {
        return {
          _tag: "Err",
          error: {
            _tag: "ParseZoneShapeError",
            message: "Each polygon point needs two numbers: x,y",
          },
        };
      }
      const px = pair[0];
      const py = pair[1];
      if (px === undefined || py === undefined || !inUnit(px) || !inUnit(py)) {
        return {
          _tag: "Err",
          error: {
            _tag: "ParseZoneShapeError",
            message: "Polygon point values must be in 0..1",
          },
        };
      }
      points.push({ x: px, y: py });
    }
    if (polygonArea(points) <= 1e-12) {
      return {
        _tag: "Err",
        error: { _tag: "ParseZoneShapeError", message: "Polygon is degenerate" },
      };
    }
    return { _tag: "Ok", shape: { _tag: "Polygon", points } };
  }

  return {
    _tag: "Err",
    error: { _tag: "ParseZoneShapeError", message: "Zone shape must start with rect: or poly:" },
  };
};

export const encodeZoneShape = (shape: ZoneShape): string => {
  if (shape._tag === "Rect") {
    return `rect:${shape.x},${shape.y},${shape.w},${shape.h}`;
  }
  const parts = shape.points.map((p) => `${p.x},${p.y}`);
  return `poly:${parts.join(";")}`;
};

const clampInt = (value: number, min: number, max: number): number => {
  const rounded = Math.round(value);
  if (rounded < min) {
    return min;
  }
  if (rounded > max) {
    return max;
  }
  return rounded;
};

const clampBox = (box: PixelBox, imageWidth: number, imageHeight: number): PixelBox => {
  const left = clampInt(box.left, 0, Math.max(0, imageWidth - 1));
  const top = clampInt(box.top, 0, Math.max(0, imageHeight - 1));
  let width = Math.max(1, Math.round(box.width));
  let height = Math.max(1, Math.round(box.height));
  if (left + width > imageWidth) {
    width = Math.max(1, imageWidth - left);
  }
  if (top + height > imageHeight) {
    height = Math.max(1, imageHeight - top);
  }
  return { left, top, width, height };
};

export const boundingBox = (
  shape: ZoneShape,
  imageWidth: number,
  imageHeight: number,
): PixelBox => {
  if (shape._tag === "Rect") {
    const raw: PixelBox = {
      left: shape.x * imageWidth,
      top: shape.y * imageHeight,
      width: shape.w * imageWidth,
      height: shape.h * imageHeight,
    };
    return clampBox(raw, imageWidth, imageHeight);
  }

  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const p of shape.points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const raw: PixelBox = {
    left: minX * imageWidth,
    top: minY * imageHeight,
    width: (maxX - minX) * imageWidth,
    height: (maxY - minY) * imageHeight,
  };
  return clampBox(raw, imageWidth, imageHeight);
};

const pointInPolygonEvenOdd = (
  x: number,
  y: number,
  points: ReadonlyArray<{ readonly x: number; readonly y: number }>,
): boolean => {
  let inside = false;
  const n = points.length;
  for (let i = 0, j = n - 1; i < n; j = i, i++) {
    const pi = points[i];
    const pj = points[j];
    if (pi === undefined || pj === undefined) {
      continue;
    }
    const intersects =
      pi.y > y !== pj.y > y && x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
};

const relativePointInShape = (shape: ZoneShape, x: number, y: number): boolean => {
  if (shape._tag === "Rect") {
    return x >= shape.x && x <= shape.x + shape.w && y >= shape.y && y <= shape.y + shape.h;
  }
  return pointInPolygonEvenOdd(x, y, shape.points);
};

export const polygonMask = (
  shape: ZoneShape,
  box: PixelBox,
  imageWidth: number,
  imageHeight: number,
): Uint8Array => {
  const mask = new Uint8Array(box.width * box.height);
  for (let row = 0; row < box.height; row++) {
    for (let col = 0; col < box.width; col++) {
      const px = box.left + col + 0.5;
      const py = box.top + row + 0.5;
      const rx = px / imageWidth;
      const ry = py / imageHeight;
      const inside = relativePointInShape(shape, rx, ry);
      if (inside) {
        mask[row * box.width + col] = 1;
      }
    }
  }
  return mask;
};
