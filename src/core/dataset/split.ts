import type { DatasetSplit, ExportRatios } from "./types.ts";

export const DEFAULT_BLOCK_MS = 10 * 60 * 1_000;

export const DEFAULT_RATIOS: ExportRatios = { train: 0.7, val: 0.15, test: 0.15 };

export const DEFAULT_SPLIT_SEED = 42;

export const timeBlockId = (at: number, blockMs: number): number => Math.floor(at / blockMs);

const mixSeed = (seed: number, block: number): number => {
  let h = seed ^ block;
  h = Math.imul(h ^ (h >>> 16), 0x7feb_352d);
  h = Math.imul(h ^ (h >>> 15), 0x846c_a68b);
  return (h ^ (h >>> 16)) >>> 0;
};

export const splitForBlock = (
  block: number,
  seed: number,
  ratios: ExportRatios = DEFAULT_RATIOS,
): DatasetSplit => {
  const unit = mixSeed(seed, block) / 4_294_967_296;
  if (unit < ratios.train) {
    return "train";
  }
  if (unit < ratios.train + ratios.val) {
    return "val";
  }
  return "test";
};

export const splitForAt = (
  at: number,
  seed: number,
  blockMs: number = DEFAULT_BLOCK_MS,
  ratios: ExportRatios = DEFAULT_RATIOS,
): DatasetSplit => splitForBlock(timeBlockId(at, blockMs), seed, ratios);
