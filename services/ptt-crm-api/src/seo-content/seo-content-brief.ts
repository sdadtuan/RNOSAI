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

export function briefRoundTrip(raw: unknown): Record<string, unknown> {
  const previous =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const parsed = parseBriefForm(previous);
  return serializeBriefForm(parsed.form, parsed.extras, previous);
}
