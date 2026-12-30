export const SEO_RANK_CSV_REQUIRED = ['phrase hoặc keyword'] as const;

export interface RankCsvRow {
  line: number;
  phrase: string;
  position: number | null;
  date: string;
  url: string;
  source: string;
}

export interface RankCsvParseResult {
  rows: RankCsvRow[];
  errors: Array<{ line: number; error: string }>;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (ch === ',' && !quoted) {
      out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current.trim());
  return out;
}

function isoDateOk(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseRankCsv(csvText: string, today = new Date().toISOString().slice(0, 10)): RankCsvParseResult {
  const lines = csvText.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line, idx, all) => line.trim() || idx < all.length - 1);
  const errors: Array<{ line: number; error: string }> = [];
  if (!lines.length || !lines[0].trim()) {
    return { rows: [], errors: [{ line: 1, error: 'Thiếu dòng header. Cần các cột: phrase, position, date.' }] };
  }
  const headers = splitCsvLine(lines[0]).map((h) => h.replace(/^"|"$/g, '').toLowerCase());
  if (!headers.includes('phrase') && !headers.includes('keyword')) {
    errors.push({ line: 1, error: 'Header thiếu cột bắt buộc phrase hoặc keyword.' });
  }
  const rows: RankCsvRow[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const lineNo = i + 1;
    if (!lines[i].trim()) continue;
    const cols = splitCsvLine(lines[i]).map((c) => c.replace(/^"|"$/g, ''));
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] ?? '';
    });
    const phrase = String(row.phrase || row.keyword || '')
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.,;:!?…]+$/g, '')
      .trim();
    if (!phrase) {
      errors.push({ line: lineNo, error: 'Thiếu phrase/keyword.' });
      continue;
    }
    const date = (row.date || row.snapshot_date || today).trim();
    if (!isoDateOk(date)) {
      errors.push({ line: lineNo, error: `Ngày không hợp lệ "${date}". Dùng YYYY-MM-DD.` });
      continue;
    }
    const posRaw = (row.position || row.rank || '').trim();
    let position: number | null = null;
    if (posRaw) {
      position = Number.parseFloat(posRaw);
      if (!Number.isFinite(position) || position < 1) {
        errors.push({ line: lineNo, error: `Vị trí không hợp lệ "${posRaw}". Dùng số >= 1.` });
        continue;
      }
      if (!Number.isInteger(position)) {
        errors.push({ line: lineNo, error: `Vị trí "${posRaw}" phải là số nguyên >= 1.` });
        continue;
      }
    }
    rows.push({
      line: lineNo,
      phrase,
      position,
      date,
      url: row.url || row.url_found || '',
      source: row.source || 'import',
    });
  }
  if (lines.length < 2) {
    errors.push({ line: 1, error: 'File chỉ có header, chưa có dòng dữ liệu.' });
  }
  return { rows, errors };
}
