import type { PersonBox } from "./personFilter.ts";

// Normalised 0-1 frame coordinates, the same as a person box.
export type FaceBox = PersonBox;

export type NormalizedBox = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

export type PixelBox = {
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
  box: NormalizedBox,
  marginRatio = MARGIN_RATIO,
): NormalizedBox => {
  const marginX = box.w * marginRatio;
  const marginY = box.h * marginRatio;
  const x = clamp(box.x - marginX, 0, 1);
  const y = clamp(box.y - marginY, 0, 1);
  const right = clamp(box.x + box.w + marginX, 0, 1);
  const bottom = clamp(box.y + box.h + marginY, 0, 1);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
};

// Gives undefined when the box has no pixels in the image.
export const toPixelBox = (
  box: NormalizedBox,
  imageWidth: number,
  imageHeight: number,
): PixelBox | undefined => {
  const left = clamp(Math.floor(box.x * imageWidth), 0, imageWidth);
  const top = clamp(Math.floor(box.y * imageHeight), 0, imageHeight);
  const right = clamp(Math.ceil((box.x + box.w) * imageWidth), 0, imageWidth);
  const bottom = clamp(Math.ceil((box.y + box.h) * imageHeight), 0, imageHeight);
  return right > left && bottom > top
    ? { left, top, width: right - left, height: bottom - top }
    : undefined;
};

const centreInBox = (face: FaceBox, box: NormalizedBox): boolean => {
  const centreX = face.x + face.w / 2;
  const centreY = face.y + face.h / 2;
  return (
    centreX >= box.x && centreX <= box.x + box.w && centreY >= box.y && centreY <= box.y + box.h
  );
};

// Each face box gets a margin. Each person box without a face gets a head-region fallback.
export const blurRegions = (
  faces: ReadonlyArray<FaceBox>,
  persons: ReadonlyArray<PersonBox>,
  minPersonConfidence: number,
): ReadonlyArray<NormalizedBox> => {
  const heads = persons
    .filter(
      (person) =>
        person.confidence >= minPersonConfidence &&
        !faces.some((face) => centreInBox(face, person)),
    )
    .map((person) => ({ ...person, h: person.h * HEAD_HEIGHT_RATIO }));
  return [...faces, ...heads].map((box) => expandNormalizedBox(box));
};
