const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function looksLikeStaffId(value: string | null | undefined): boolean {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (UUID_RE.test(text)) return true;
  return /^\d+$/.test(text);
}

export function displayStaffName(input: {
  stored?: string | null;
  resolvedName?: string | null;
}): string {
  const resolved = String(input.resolvedName ?? '').trim();
  if (resolved) return resolved;
  const stored = String(input.stored ?? '').trim();
  if (!stored) return 'Không rõ tên';
  if (looksLikeStaffId(stored)) return 'Không rõ tên';
  return stored;
}

export function formatIctDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) bag[part.type] = part.value;
  return `${bag.day}/${bag.month}/${bag.year} ${bag.hour}:${bag.minute} ICT (UTC+7)`;
}

export interface VersionDiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
}

export function diffVersionText(left: string, right: string): VersionDiffLine[] {
  const a = String(left ?? '').split(/\r?\n/);
  const b = String(right ?? '').split(/\r?\n/);
  const rows: VersionDiffLine[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    const leftLine = a[i];
    const rightLine = b[i];
    if (leftLine === rightLine) {
      if (leftLine != null) rows.push({ kind: 'same', text: leftLine });
      continue;
    }
    if (leftLine != null) rows.push({ kind: 'del', text: leftLine });
    if (rightLine != null) rows.push({ kind: 'add', text: rightLine });
  }
  return rows;
}

export function restoreSummary(versionNumber: number): string {
  return `Khôi phục từ phiên bản v${versionNumber}`;
}
