import type { ManifestRow, SummaryCounts } from "./types.ts";

export const buildSummary = (rows: ReadonlyArray<ManifestRow>): SummaryCounts => {
  const byZoneSplitClass = new Map<string, number>();
  const byZoneSplitSource = new Map<string, number>();
  const models = new Set<string>();
  let dateFrom: number | undefined;
  let dateTo: number | undefined;

  for (const row of rows) {
    const classKey = `${row.zone}:${row.split}:class=${row.class}`;
    byZoneSplitClass.set(classKey, (byZoneSplitClass.get(classKey) ?? 0) + 1);
    const sourceKey = `${row.zone}:${row.split}:source=${row.labelSource}`;
    byZoneSplitSource.set(sourceKey, (byZoneSplitSource.get(sourceKey) ?? 0) + 1);
    if (row.model.length > 0) {
      models.add(row.model);
    }
    if (dateFrom === undefined || row.at < dateFrom) {
      dateFrom = row.at;
    }
    if (dateTo === undefined || row.at > dateTo) {
      dateTo = row.at;
    }
  }

  const sortEntries = (map: Map<string, number>) =>
    [...map.entries()].sort(([left], [right]) => left.localeCompare(right));

  return {
    byZoneSplitClass: sortEntries(byZoneSplitClass),
    byZoneSplitSource: sortEntries(byZoneSplitSource),
    models: [...models].sort(),
    dateFrom,
    dateTo,
    total: rows.length,
  };
};
