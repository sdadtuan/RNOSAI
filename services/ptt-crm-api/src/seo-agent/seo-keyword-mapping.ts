export type SuggestionSource = 'rank_target' | 'gsc_query_page' | 'cluster_target' | 'manual';

/** D: rank target, then the GSC page with the most clicks then impressions, then cluster target. */
export function suggestTargetUrl(input: {
  rankTarget: string | null;
  gscPage: string | null;
  clusterTarget: string | null;
}): { url: string | null; source: SuggestionSource } {
  if (input.rankTarget) return { url: input.rankTarget, source: 'rank_target' };
  if (input.gscPage) return { url: input.gscPage, source: 'gsc_query_page' };
  if (input.clusterTarget) return { url: input.clusterTarget, source: 'cluster_target' };
  return { url: null, source: 'manual' };
}

export function previousPeriod(period: string): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month === 1) return `${year - 1}-12`;
  return `${year}-${String(month - 1).padStart(2, '0')}`;
}
