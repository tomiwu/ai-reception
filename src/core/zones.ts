export type Zone = "guest" | "staff";

export type Point = {
  readonly x: number;
  readonly y: number;
};

export type Rect = {
  readonly _tag: "Rect";
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

export type Polygon = {
  readonly _tag: "Polygon";
  readonly points: ReadonlyArray<Point>;
};

export type ZoneShape = Rect | Polygon;

export type NamedZoneShape = { readonly zone: Zone; readonly shape: ZoneShape };

// The guest zone, and the staff zone when it is set.
export const configuredZones = (zones: {
  readonly guestZone: ZoneShape;
  readonly staffZone?: ZoneShape | undefined;
}): ReadonlyArray<NamedZoneShape> =>
  zones.staffZone === undefined
    ? [{ zone: "guest", shape: zones.guestZone }]
    : [
        { zone: "guest", shape: zones.guestZone },
        { zone: "staff", shape: zones.staffZone },
      ];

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

const DECIMAL = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const inUnit = (value: number): boolean => value >= 0 && value <= 1;

const fail = (message: string): ParseZoneShapeResult => ({
  _tag: "Err",
  error: { _tag: "ParseZoneShapeError", message },
});

const ok = (shape: ZoneShape): ParseZoneShapeResult => ({ _tag: "Ok", shape });

const parseDecimal = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!DECIMAL.test(trimmed)) {
    return undefined;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
};

function parseList(text: string, count: 2): readonly [number, number] | undefined;
function parseList(text: string, count: 4): readonly [number, number, number, number] | undefined;
function parseList(text: string, count: number): ReadonlyArray<number> | undefined {
  const parts = text.split(",");
  if (parts.length !== count) {
    return undefined;
  }
  const values: number[] = [];
  for (const part of parts) {
    const value = parseDecimal(part);
    if (value === undefined) {
      return undefined;
    }
    values.push(value);
  }
  return values;
}

const polygonArea = (points: ReadonlyArray<Point>): number => {
  let sum = 0;
  const count = points.length;
  for (let i = 0; i < count; i++) {
    const start = points[i] ?? { x: 0, y: 0 };
    const end = points[(i + 1) % count] ?? { x: 0, y: 0 };
    sum += start.x * end.y - end.x * start.y;
  }
  return Math.abs(sum) / 2;
};

const parseRect = (body: string): ParseZoneShapeResult => {
  const nums = parseList(body, 4);
  if (nums === undefined) {
    return fail("Rectangle needs four numbers: x,y,w,h");
  }
  const [x, y, w, h] = nums;
  if (![x, y, w, h].every(inUnit) || w <= 0 || h <= 0) {
    return fail("Rectangle values must be in 0..1 with width and height above 0");
  }
  return ok({ _tag: "Rect", x, y, w, h });
};

const parsePolygon = (body: string): ParseZoneShapeResult => {
  const texts = body.split(";").map((part) => part.trim());
  if (texts.length < 3) {
    return fail("Polygon needs at least three points");
  }
  const points: Point[] = [];
  for (const text of texts) {
    const pair = parseList(text, 2);
    if (pair === undefined) {
      return fail("Each polygon point needs two numbers: x,y");
    }
    const [x, y] = pair;
    if (!inUnit(x) || !inUnit(y)) {
      return fail("Polygon point values must be in 0..1");
    }
    points.push({ x, y });
  }
  if (polygonArea(points) <= 1e-12) {
    return fail("Polygon is degenerate");
  }
  return ok({ _tag: "Polygon", points });
};

export const parseZoneShape = (text: string): ParseZoneShapeResult => {
  const trimmed = text.trim();
  if (trimmed === "") {
    return fail("Zone shape is empty");
  }
  if (trimmed.startsWith("rect:")) {
    return parseRect(trimmed.slice("rect:".length));
  }
  if (trimmed.startsWith("poly:")) {
    return parsePolygon(trimmed.slice("poly:".length));
  }
  return fail("Zone shape must start with rect: or poly:");
};

export const encodeZoneShape = (shape: ZoneShape): string => {
  if (shape._tag === "Rect") {
    return `rect:${shape.x},${shape.y},${shape.w},${shape.h}`;
  }
  return `poly:${shape.points.map((point) => `${point.x},${point.y}`).join(";")}`;
};

const clamp = (value: number, min: number, max: number): number => {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
};

const roundedEdge = (value: number, limit: number): number =>
  clamp(Math.round(value), 0, Math.max(0, limit));

const pixelSpan = (
  startRaw: number,
  endRaw: number,
  limit: number,
): { readonly start: number; readonly size: number } => {
  let start = roundedEdge(startRaw, limit);
  let end = roundedEdge(endRaw, limit);
  if (end <= start) {
    if (start >= limit) {
      start = limit > 0 ? limit - 1 : 0;
    }
    end = limit > 0 ? Math.min(limit, start + 1) : start;
  }
  return { start, size: end - start };
};

const boxFromEdges = (
  leftRaw: number,
  topRaw: number,
  rightRaw: number,
  bottomRaw: number,
  imageWidth: number,
  imageHeight: number,
): PixelBox => {
  const x = pixelSpan(leftRaw, rightRaw, imageWidth);
  const y = pixelSpan(topRaw, bottomRaw, imageHeight);
  return { left: x.start, top: y.start, width: x.size, height: y.size };
};

export const expandPixelBox = (
  box: PixelBox,
  marginX: number,
  marginY: number,
  imageWidth: number,
  imageHeight: number,
): PixelBox =>
  boxFromEdges(
    box.left - marginX,
    box.top - marginY,
    box.left + box.width + marginX,
    box.top + box.height + marginY,
    imageWidth,
    imageHeight,
  );

export const boundingBox = (
  shape: ZoneShape,
  imageWidth: number,
  imageHeight: number,
): PixelBox => {
  if (shape._tag === "Rect") {
    return boxFromEdges(
      shape.x * imageWidth,
      shape.y * imageHeight,
      (shape.x + shape.w) * imageWidth,
      (shape.y + shape.h) * imageHeight,
      imageWidth,
      imageHeight,
    );
  }
  const first = shape.points[0] ?? { x: 0, y: 0 };
  let minX = first.x;
  let minY = first.y;
  let maxX = first.x;
  let maxY = first.y;
  for (const point of shape.points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return boxFromEdges(
    minX * imageWidth,
    minY * imageHeight,
    maxX * imageWidth,
    maxY * imageHeight,
    imageWidth,
    imageHeight,
  );
};

const pointInPolygonEvenOdd = (x: number, y: number, points: ReadonlyArray<Point>): boolean => {
  let inside = false;
  const count = points.length;
  for (let i = 0, j = count - 1; i < count; j = i, i++) {
    const current = points[i] ?? { x: 0, y: 0 };
    const previous = points[j] ?? { x: 0, y: 0 };
    const crosses = current.y > y !== previous.y > y;
    if (
      crosses &&
      x < ((previous.x - current.x) * (y - current.y)) / (previous.y - current.y) + current.x
    ) {
      inside = !inside;
    }
  }
  return inside;
};

type NormalizedBox = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

// Liang-Barsky clip: true when a part of the segment from a to b is in the box.
const segmentHitsBox = (a: Point, b: Point, box: NormalizedBox): boolean => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const sides: ReadonlyArray<readonly [number, number]> = [
    [-dx, a.x - box.x],
    [dx, box.x + box.w - a.x],
    [-dy, a.y - box.y],
    [dy, box.y + box.h - a.y],
  ];
  let enter = 0;
  let leave = 1;
  for (const [p, q] of sides) {
    if (p === 0 && q < 0) {
      return false;
    }
    if (p < 0) {
      enter = Math.max(enter, q / p);
    } else if (p > 0) {
      leave = Math.min(leave, q / p);
    }
  }
  return enter <= leave;
};

// A person box overlaps a zone when a part of the box is in the zone.
export const boxOverlapsZone = (shape: ZoneShape, box: NormalizedBox): boolean => {
  if (shape._tag === "Rect") {
    return (
      box.x < shape.x + shape.w &&
      box.x + box.w > shape.x &&
      box.y < shape.y + shape.h &&
      box.y + box.h > shape.y
    );
  }
  // The box is fully in the polygon, or a polygon edge goes through the box.
  const { points } = shape;
  return (
    pointInPolygonEvenOdd(box.x + box.w / 2, box.y + box.h / 2, points) ||
    points.some((point, index) =>
      segmentHitsBox(point, points[(index + 1) % points.length] ?? point, box),
    )
  );
};

// x and y are normalised (0-1), same as the zone settings. A point on a rectangle edge is inside.
// A polygon uses the even-odd rule: a point on a left edge is inside, on a right edge it is not.
export const pointInZone = (shape: ZoneShape, x: number, y: number): boolean => {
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
      const x = (box.left + col + 0.5) / imageWidth;
      const y = (box.top + row + 0.5) / imageHeight;
      if (pointInZone(shape, x, y)) {
        mask[row * box.width + col] = 1;
      }
    }
  }
  return mask;
};
