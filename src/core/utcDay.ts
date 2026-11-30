// UTC calendar day for label store folders. Pure: the caller passes the time.
export const utcDayKey = (atMs: number): string => {
  const date = new Date(atMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};
