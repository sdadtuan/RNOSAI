export interface TrackedKeywordInput {
  keyword: string;
  targetUrl: string | null;
  locationCode: number;
  languageCode: string;
  device: string;
  depth: number;
  priority: number;
  active: boolean;
}

/** Keep submitted keywords that have text. Blank form rows are dropped before sync. */
export function trackedKeywordsToSync(rows: TrackedKeywordInput[]): TrackedKeywordInput[] {
  return rows
    .map((row) => ({ ...row, keyword: row.keyword.trim() }))
    .filter((row) => row.keyword.length > 0);
}
