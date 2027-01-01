export function topBand(rank: number | null, max: number): boolean {
  return rank != null && rank >= 1 && rank <= max;
}

export function top100Label(depthUsed: number | null): { countReady: boolean; reason: string | null } {
  if (depthUsed != null && depthUsed >= 100) return { countReady: true, reason: null };
  return { countReady: false, reason: 'độ sâu kiểm tra chưa đủ 100' };
}
