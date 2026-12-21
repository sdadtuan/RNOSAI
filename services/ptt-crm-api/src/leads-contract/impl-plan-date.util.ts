import { ictDate } from '../leads-funnel/business-hours.util';

/** Normalize PG `date` / JS Date / ISO string to `YYYY-MM-DD` without timezone shift. */
export function formatImplPlanDate(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  return null;
}

export function parseImplPlanDeadlineInput(value: string | null | undefined): string | null {
  if (value == null || !String(value).trim()) return null;
  const formatted = formatImplPlanDate(value);
  if (formatted) return formatted;
  throw new Error('Deadline phải dạng YYYY-MM-DD.');
}

/** Datetime-local without a zone is Asia/Saigon. ISO strings are parsed as instants. */
export function parseImplPlanDeadlineAtInput(value: string | null | undefined): string | null {
  if (value == null || !String(value).trim()) return null;
  const raw = String(value).trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(raw);
  const hasZone = /Z$|[+-]\d{2}:\d{2}$/.test(raw);
  if (local && !hasZone) {
    const minutes = Number(local[4]) * 60 + Number(local[5]);
    return ictDate(Number(local[1]), Number(local[2]) - 1, Number(local[3]), minutes).toISOString();
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error('Hạn phải có ngày và giờ.');
  return parsed.toISOString();
}

/** Normalize PG timestamptz / JS Date to ISO 8601 (not Date.toString). */
export function formatImplPlanTimestamp(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString();
  }
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  return null;
}

export function deadlineToXlsxDdMmYyyy(iso: string | null | undefined): string {
  const d = formatImplPlanDate(iso);
  if (!d) return '';
  const [y, m, day] = d.split('-');
  return `${day}/${m}/${y}`;
}