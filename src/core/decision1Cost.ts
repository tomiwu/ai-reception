// Official Gemini Decision 1 input price (USD per 1M input tokens). Output is not billed.
export const DECISION1_INPUT_USD_PER_MILLION = 0.1;

export const decision1CostUsd = (inputTokens: number): number =>
  (inputTokens / 1_000_000) * DECISION1_INPUT_USD_PER_MILLION;
