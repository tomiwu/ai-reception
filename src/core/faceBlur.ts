import type { PersonBox } from "./personFilter.ts";

export type FaceBox = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly confidence: number;
};

export type PixelBlurBox = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

const MARGIN_RATIO = 0.2;
// Blur the top part of the person box when no face is found.
const HEAD_HEIGHT_RATIO = 0.4;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export const expandNormalizedBox = (
  box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  marginRatio = MARGIN_RATIO,
): { readonly x: number; readonly y: number; readonly w: number; readonly h: number } => {
  const marginX = box.w * marginRatio;
  const marginY = box.h * marginRatio;
  const x = clamp(box.x - marginX, 0, 1);
  const y = clamp(box.y - marginY, 0, 1);
  const right = clamp(box.x + box.w + marginX, 0, 1);
  const bottom = clamp(box.y + box.h + marginY, 0, 1);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
};

export const toPixelBox = (
  box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  imageWidth: number,
  imageHeight: number,
): PixelBlurBox => {
  const left = Math.floor(box.x * imageWidth);
  const top = Math.floor(box.y * imageHeight);
  const width = Math.max(1, Math.ceil(box.w * imageWidth));
  const height = Math.max(1, Math.ceil(box.h * imageHeight));
  return {
    left: clamp(left, 0, Math.max(0, imageWidth - 1)),
    top: clamp(top, 0, Math.max(0, imageHeight - 1)),
    width: clamp(width, 1, imageWidth - left),
    height: clamp(height, 1, imageHeight - top),
  };
};

export const headFallbackBox = (person: PersonBox): FaceBox => ({
  x: person.x,
  y: person.y,
  w: person.w,
  h: person.h * HEAD_HEIGHT_RATIO,
  confidence: person.confidence,
});

const centreInBox = (
  face: FaceBox,
  box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): boolean => {
  const centreX = face.x + face.w / 2;
  const centreY = face.y + face.h / 2;
  return (
    centreX >= box.x && centreX <= box.x + box.w && centreY >= box.y && centreY <= box.y + box.h
  );
};

// Face boxes win. Each unmatched person box gets a head-region fallback.
export const blurRegions = (
  faces: ReadonlyArray<FaceBox>,
  persons: ReadonlyArray<PersonBox> | undefined,
  minPersonConfidence: number,
): ReadonlyArray<{
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}> => {
  const faceRegions = faces.map((face) => expandNormalizedBox(face));
  if (persons === undefined) {
    return faceRegions;
  }
  const fallbacks = persons
    .filter(
      (person) =>
        person.confidence >= minPersonConfidence &&
        !faces.some((face) => centreInBox(face, person)),
    )
    .map((person) => expandNormalizedBox(headFallbackBox(person)));
  return [...faceRegions, ...fallbacks];
};
