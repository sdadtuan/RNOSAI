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

/** Twelve months ending on the last day of the report period. */
export function trendsWindow(period: string): { date_from: string; date_to: string } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const end = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const start = new Date(Date.UTC(year, month - 12, 1));
  return {
    date_from: `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}-01`,
    date_to: `${year}-${match[2]}-${String(end).padStart(2, '0')}`,
  };
}

export function parseTrendsCsv(csv: string): Array<{ keyword: string; date: string | null; value: number | null }> {
  const lines = csv.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((item) => item.trim().toLowerCase());
  const keywordAt = headers.indexOf('keyword');
  const valueAt = headers.findIndex((header) => header === 'value' || header === 'interest');
  const dateAt = headers.indexOf('date');
  if (keywordAt < 0 || valueAt < 0) return [];
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const raw = (cells[valueAt] ?? '').trim();
    const value = raw === '' ? null : Number(raw);
    return {
      keyword: (cells[keywordAt] ?? '').trim(),
      date: dateAt >= 0 ? ((cells[dateAt] ?? '').trim() || null) : null,
      value: value != null && Number.isFinite(value) ? value : null,
    };
  }).filter((row) => row.keyword);
}

export function trendsSeriesFromManual(value: unknown): Array<{ keyword: string; date: string | null; value: number | null }> {
  if (value && typeof value === 'object' && Array.isArray((value as { series?: unknown }).series)) {
    return (value as { series: Array<{ keyword?: unknown; date?: unknown; value?: unknown }> }).series.map((row) => ({
      keyword: String(row.keyword ?? ''),
      date: row.date == null || row.date === '' ? null : String(row.date),
      value: row.value == null || row.value === '' ? null : Number(row.value),
    })).filter((row) => row.keyword);
  }
  const csv = value && typeof value === 'object' ? String((value as { csv?: unknown }).csv ?? '') : '';
  return parseTrendsCsv(csv);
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
