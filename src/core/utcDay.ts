// UTC calendar day for label store folders. Pure: the caller passes the time.
export const utcDayKey = (atMs: number): string => {
  const date = new Date(atMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

// Start of a `YYYY-MM-DD` UTC day in ms. Undefined for a bad text or a day that does not exist.
export const utcDayStart = (day: string): number | undefined => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return undefined;
  }
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(at) && utcDayKey(at) === day ? at : undefined;
};
