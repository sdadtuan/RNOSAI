export const ZERO_FABRICATED_NUMBERS_RULE =
  'Chỉ nêu số liệu có trong ngữ cảnh thật được truyền vào. Thiếu dữ liệu nào phải ghi rõ "chưa có dữ liệu". Không tự ước lượng, không làm tròn thành số khác, không bịa con số.';

export function withZeroFabricationGuard(prompt: string): string {
  const text = String(prompt ?? '');
  if (text.includes(ZERO_FABRICATED_NUMBERS_RULE)) return text;
  return `${ZERO_FABRICATED_NUMBERS_RULE}\n${text}`;
}

/** Digits inside identifiers such as GA4, H1, or NOINDEX_HOME are not metrics. */
const STANDALONE_NUMBER = /(?<![A-Za-z0-9_])\d[\d.,]*(?![A-Za-z0-9_])/g;

function collectNumbers(value: unknown, into: Set<string>): void {
  if (value == null) return;
  if (typeof value === 'number' && Number.isFinite(value)) {
    into.add(normalizeNumber(value));
    return;
  }
  if (typeof value === 'string') {
    for (const match of value.matchAll(STANDALONE_NUMBER)) into.add(normalizeNumber(match[0]));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, into);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectNumbers(item, into);
  }
}

function normalizeNumber(raw: unknown): string {
  const text = String(raw).replace(/,/g, '');
  const number = Number(text);
  if (!Number.isFinite(number)) return String(raw);
  return String(number);
}

/** Numbers in model text that are not present in the supplied context. Dates and years are ignored. */
export function findFabricatedNumbers(text: string, context: unknown): string[] {
  const allowed = new Set<string>();
  collectNumbers(context, allowed);
  const bad = new Set<string>();
  const cleaned = String(text ?? '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/g, ' ')
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ');
  for (const match of cleaned.matchAll(STANDALONE_NUMBER)) {
    const token = match[0].replace(/[.,]+$/, '');
    const key = normalizeNumber(token);
    if (/^(19|20)\d{2}$/.test(key)) continue;
    if (!allowed.has(key)) bad.add(token);
  }
  return [...bad];
}
