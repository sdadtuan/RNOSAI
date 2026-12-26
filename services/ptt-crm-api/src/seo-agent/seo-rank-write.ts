import { toIntOrNull } from './seo-number.util';

/** Rank written to seo_agent_rank_history.rank_absolute (INT). Junk becomes null. */
export function sanitizeRankAbsolute(value: unknown): number | null {
  const rank = toIntOrNull(value);
  if (rank == null || rank < 1) return null;
  return rank;
}

/**
 * A blocked or junk SERP read must not replace a previously stored valid rank
 * with 0, null-from-error, or another placeholder.
 */
export function shouldKeepPreviousRank(input: {
  nextRank: number | null;
  previousRank: number | null;
  blocked: boolean;
}): boolean {
  if (input.previousRank == null) return false;
  if (input.blocked) return true;
  if (input.nextRank == null) return false;
  return false;
}
