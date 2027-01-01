export function defaultCompare(period: string): { label: string; from: string; to: string } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return null;
  const year = Number(match[1]) - 1;
  const month = match[2];
  const from = `${year}-${month}-01`;
  const end = new Date(Date.UTC(year, Number(month), 0)).getUTCDate();
  return { label: `${period} so với ${year}-${month}`, from, to: `${year}-${month}-${String(end).padStart(2, '0')}` };
}

export function assertCompareLabel(label: string | null | undefined): string {
  const value = String(label ?? '').trim();
  if (!value) throw new Error('compare_period_required');
  return value;
}

export function parseTrendsSeries(body: string): unknown[] | null {
  try {
    const json = JSON.parse(body) as { tasks?: Array<{ result?: unknown[] }> };
    const result = json.tasks?.[0]?.result;
    return Array.isArray(result) && result.length ? result : null;
  } catch {
    return null;
  }
}
