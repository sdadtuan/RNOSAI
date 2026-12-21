/**
 * Resolve the services of an AI draft quote to CRM price-list (library) items.
 * Never invents prices: it only returns item codes; the quote builder prices them from the CRM catalog.
 */

/** Legacy lifecycle slugs -> library service group codes. */
export const SLUG_TO_LIBRARY_GROUP: Record<string, string> = {
  'facebook-ads': 'ADS',
  'meta-lead-gen': 'ADS',
  'quang-cao-facebook': 'ADS',
  'quang-cao-google': 'ADS',
  'lead-gen': 'ADS',
  'tiep-thi-noi-dung': 'CS',
  'dich-vu-seo-tong-the': 'SEO',
  'nhan-dien-thuong-hieu': 'BI',
  'thiet-ke-website': 'WEB',
  'thiet-ke-landing-page': 'WEB',
  'ai-chatbot-ban-hang': 'BOT',
  'thiet-lap-crm': 'CRM',
};

export type ServiceRef =
  | { kind: 'item'; id: number; raw: string }
  | { kind: 'item_code'; code: string; raw: string }
  | { kind: 'group'; code: string; raw: string }
  | { kind: 'unknown'; raw: string };

const ITEM_CODE_RE = /^[A-Z]{2,6}-\d{2}-\d{2}$/;

export function parseServiceRef(raw: unknown, knownGroups: Set<string>): ServiceRef {
  const s = String(raw ?? '').trim();
  if (!s) return { kind: 'unknown', raw: s };
  const m = /^item:(\d+)$/i.exec(s);
  if (m) return { kind: 'item', id: Number(m[1]), raw: s };
  const up = s.toUpperCase();
  if (ITEM_CODE_RE.test(up)) return { kind: 'item_code', code: up, raw: s };
  if (knownGroups.has(up)) return { kind: 'group', code: up, raw: s };
  const alias = SLUG_TO_LIBRARY_GROUP[s.toLowerCase()];
  if (alias) return { kind: 'group', code: alias, raw: s };
  return { kind: 'unknown', raw: s };
}

/**
 * Which service references to price:
 * - explicit catalog picks (item:<id> / item codes) in brief.services_interested win;
 * - otherwise the deal service slug (presales / brief), then group codes in services_interested.
 */
export function collectServiceRefs(
  input: { presalesSlug?: unknown; briefSlug?: unknown; interested?: unknown },
  knownGroups: Set<string>,
): ServiceRef[] {
  const interested = Array.isArray(input.interested) ? input.interested : [];
  const parsedInterested = interested.map((x) => parseServiceRef(x, knownGroups));
  const explicit = parsedInterested.filter((r) => r.kind === 'item' || r.kind === 'item_code');
  let refs: ServiceRef[];
  if (explicit.length) {
    refs = explicit;
  } else {
    refs = [];
    for (const s of [input.presalesSlug, input.briefSlug]) {
      const r = parseServiceRef(s, knownGroups);
      if (r.raw) refs.push(r);
    }
    refs.push(...parsedInterested.filter((r) => r.kind === 'group'));
  }
  const seen = new Set<string>();
  return refs.filter((r) => {
    const k = r.kind + ':' + (r.kind === 'item' ? r.id : r.kind === 'unknown' ? r.raw.toLowerCase() : r.code);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Months from the AI draft / brief (timeline text like "3 tháng"), else null. */
export function monthsFromText(...texts: unknown[]): number | null {
  for (const t of texts) {
    const m = /(\d{1,2})\s*(tháng|thang|months?)/i.exec(String(t ?? ''));
    if (m) {
      const n = Number(m[1]);
      if (n > 0 && n <= 36) return n;
    }
  }
  return null;
}

/**
 * Extra price-list needs mentioned by the brief / solution that may live in another service group
 * (e.g. a facebook-ads deal that also needs image / short-video production from Content Strategy).
 * Returns keyword groups (lowercase fragments matched against item task/subtask/deliverable), one group per need.
 */
export function relatedItemKeywords(...texts: unknown[]): string[][] {
  const t = texts.map((x) => (typeof x === 'string' ? x : JSON.stringify(x ?? ''))).join(' ').toLowerCase();
  const out: string[][] = [];
  if (/video|reels|tvc|quay phim|dựng video/.test(t)) out.push(['video', 'quay phim', 'dựng video', 'biên tập video']);
  if (/hình ảnh|ảnh|banner|carousel|thiết kế|design/.test(t)) out.push(['hình ảnh', 'banner', 'carousel', 'template', 'thiết kế hình', 'creative']);
  if (/fanpage|nội dung|content|bài viết/.test(t)) out.push(['nội dung', 'fanpage', 'đăng bài', 'content']);
  return out;
}
