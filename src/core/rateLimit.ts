const WINDOW_MS = 60_000;

export type RateLimitState = {
  readonly calls: ReadonlyArray<number>;
};

export const emptyRateLimitState = (): RateLimitState => ({ calls: [] });

const prune = (calls: ReadonlyArray<number>, now: number): ReadonlyArray<number> =>
  calls.filter((at) => now - at < WINDOW_MS);

export const tryTake = (
  state: RateLimitState,
  now: number,
  maxPerMinute: number,
): { readonly allowed: boolean; readonly state: RateLimitState } => {
  const recent = prune(state.calls, now);
  if (recent.length >= maxPerMinute) {
    return { allowed: false, state: { calls: recent } };
  }
  return { allowed: true, state: { calls: [...recent, now] } };
};
