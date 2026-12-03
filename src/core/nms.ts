// Boxes in one coordinate space, with a score.
export type ScoredBox = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly confidence: number;
};

const iou = (left: ScoredBox, right: ScoredBox): number => {
  const width = Math.min(left.x + left.w, right.x + right.w) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y);
  const inter = Math.max(0, width) * Math.max(0, height);
  const union = left.w * left.h + right.w * right.h - inter;
  return union <= 0 ? 0 : inter / union;
};

// Greedy non-maximum suppression. The box with the highest score wins.
export const nms = <Box extends ScoredBox>(
  boxes: ReadonlyArray<Box>,
  maxIou: number,
): ReadonlyArray<Box> => {
  const kept: Array<Box> = [];
  for (const candidate of [...boxes].sort((left, right) => right.confidence - left.confidence)) {
    if (kept.every((box) => iou(candidate, box) < maxIou)) {
      kept.push(candidate);
    }
  }
  return kept;
};
