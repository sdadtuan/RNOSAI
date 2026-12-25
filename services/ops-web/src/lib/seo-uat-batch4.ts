import { formatIctDateTime } from './seo-uat-batch3';

export { formatIctDateTime };

export interface SeoBriefForm {
  primary_keyword: string;
  secondary_keywords: string;
  search_intent: string;
  target_audience: string;
  outline: string;
  notes: string;
  cta: string;
  internal_links: string;
  target_length: string;
}

const FORM_KEYS = new Set([
  'primary_keyword',
  'primary_topic',
  'keyword',
  'main_keyword',
  'secondary_keywords',
  'keywords',
  'search_intent',
  'intent',
  'target_audience',
  'outline',
  'sections',
  'notes',
  'objective',
  'cta',
  'internal_links',
  'target_length',
  'word_count',
  'target_word_count',
  'checklist',
]);

function asText(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean).join('\n');
  if (typeof value === 'object') return '';
  return String(value);
}

function asLines(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === 'object') {
          const row = item as Record<string, unknown>;
          return String(row.heading ?? row.title ?? row.text ?? '').trim();
        }
        return String(item ?? '').trim();
      })
      .filter(Boolean)
      .join('\n');
  }
  return asText(value);
}

export function emptyBriefForm(): SeoBriefForm {
  return {
    primary_keyword: '',
    secondary_keywords: '',
    search_intent: '',
    target_audience: '',
    outline: '',
    notes: '',
    cta: '',
    internal_links: '',
    target_length: '',
  };
}

export function parseBriefForm(raw: unknown): { form: SeoBriefForm; extras: Record<string, unknown> } {
  const brief =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(brief)) {
    if (!FORM_KEYS.has(key)) extras[key] = value;
  }
  if (brief.checklist != null) extras.checklist = brief.checklist;
  return {
    form: {
      primary_keyword: asText(brief.primary_keyword || brief.primary_topic || brief.main_keyword || brief.keyword),
      secondary_keywords: asLines(brief.secondary_keywords || brief.keywords),
      search_intent: asText(brief.search_intent || brief.intent),
      target_audience: asText(brief.target_audience),
      outline: asLines(brief.outline || brief.sections),
      notes: asText(brief.notes || brief.objective),
      cta: asText(brief.cta),
      internal_links: asLines(brief.internal_links),
      target_length: asText(brief.target_length || brief.word_count || brief.target_word_count),
    },
    extras,
  };
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n|,/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function serializeBriefForm(
  form: SeoBriefForm,
  extras: Record<string, unknown> = {},
  previous: Record<string, unknown> = {},
): Record<string, unknown> {
  const outline = splitLines(form.outline);
  const secondary = splitLines(form.secondary_keywords);
  const links = splitLines(form.internal_links);
  const next: Record<string, unknown> = {
    ...previous,
    ...extras,
    primary_keyword: form.primary_keyword.trim(),
    primary_topic: form.primary_keyword.trim() || String(previous.primary_topic ?? ''),
    secondary_keywords: secondary,
    search_intent: form.search_intent.trim(),
    intent: form.search_intent.trim() || String(previous.intent ?? ''),
    target_audience: form.target_audience.trim(),
    outline,
    sections: outline.length ? outline : previous.sections ?? outline,
    notes: form.notes.trim(),
    objective: form.notes.trim() || String(previous.objective ?? ''),
    cta: form.cta.trim(),
    internal_links: links,
    target_length: form.target_length.trim(),
  };
  if (form.target_length.trim()) next.word_count = form.target_length.trim();
  if (previous.checklist != null && extras.checklist == null) next.checklist = previous.checklist;
  return next;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function displayStaffName(value: string | null | undefined, resolved?: string | null): string {
  const name = String(resolved ?? '').trim();
  if (name) return name;
  const stored = String(value ?? '').trim();
  if (!stored) return 'Không rõ tên';
  if (UUID_RE.test(stored) || /^\d+$/.test(stored)) return 'Không rõ tên';
  return stored;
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

export const REAPPROVAL_WARNING = 'Đã chỉnh sửa sau khi duyệt — cần duyệt lại';

export function detectSeoEscalation(input: {
  proposalType?: string | null;
  title?: string | null;
  payload?: Record<string, unknown> | null;
  brief?: Record<string, unknown> | null;
}): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const payload = input.payload ?? {};
  const brief = input.brief ?? {};
  const haystack = `${input.proposalType ?? ''} ${input.title ?? ''} ${JSON.stringify(payload)} ${JSON.stringify(brief)}`.toLowerCase();
  const redirects = Array.isArray(payload.redirects)
    ? payload.redirects
    : Array.isArray(brief.redirects)
      ? brief.redirects
      : [];
  if (redirects.length >= 3 || /redirect hàng loạt|bulk redirect|redirect_batch/.test(haystack)) {
    reasons.push('Redirect hàng loạt');
  }
  if (
    payload.site_structure_change === true ||
    brief.site_structure_change === true ||
    /cấu trúc site|site structure|ia change|navigation overhaul/.test(haystack)
  ) {
    reasons.push('Thay đổi cấu trúc site lớn');
  }
  const cost = Number(payload.estimated_cost_usd ?? payload.cost_usd ?? payload.cost ?? brief.estimated_cost_usd);
  if ((Number.isFinite(cost) && cost > 0) || /phát sinh chi phí|paid tool|ngân sách/.test(haystack)) {
    reasons.push('Có phát sinh chi phí');
  }
  if (payload.escalation_required === true || brief.escalation_required === true) {
    reasons.push('Được gắn cờ leo thang');
  }
  return { required: reasons.length > 0, reasons };
}
