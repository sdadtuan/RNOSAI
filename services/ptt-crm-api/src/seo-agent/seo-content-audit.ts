/** On-page counts from crawled HTML. No network and no LLM. */

export interface ContentAuditStats {
  url: string;
  h2Count: number;
  imageCount: number;
  imagesMissingAlt: number;
  internalLinks: number;
  externalLinks: number;
  faqCount: number;
  titleLength: number;
  metaDescLength: number;
  wordCount: number;
  schemaTypes: string[];
  pageType: string;
  qualityScore: number;
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    out[match[1].toLowerCase()] = match[3] !== undefined ? match[3] : match[4];
  }
  return out;
}

function strip(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function pageTypeOf(url: string): string {
  try {
    const path = new URL(url).pathname.replace(/\/+$/, '') || '/';
    if (path === '/') return 'home';
    if (/\/blog(\/|$)/i.test(path)) return 'blog';
    return 'page';
  } catch {
    return 'page';
  }
}

function schemaTypesOf(html: string): string[] {
  const types: string[] = [];
  for (const match of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1]) as { '@graph'?: unknown[]; '@type'?: string | string[] } | unknown[];
      const nodes = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
      for (const node of nodes) {
        const typed = node as { '@type'?: string | string[] };
        if (!typed?.['@type']) continue;
        types.push(...(Array.isArray(typed['@type']) ? typed['@type'] : [typed['@type']]));
      }
    } catch {
      types.push('JSON_LD_LOI');
    }
  }
  return [...new Set(types)];
}

function faqCountOf(html: string, schemaTypes: string[]): number {
  if (schemaTypes.some((type) => type.toLowerCase() === 'faqpage')) return 1;
  if (/<(?:section|div|details)[^>]*(?:class|id)\s*=\s*["'][^"']*faq/i.test(html)) return 1;
  if (/<h[1-6][^>]*>\s*faq\b/i.test(html)) return 1;
  return 0;
}

/** Quality score from crawl counts only. The second argument is ignored so an LLM number cannot replace it. */
export function contentQualityScore(stats: Omit<ContentAuditStats, 'qualityScore' | 'pageType' | 'url'> | ContentAuditStats, _llmScore?: number): number {
  let score = 100;
  if (stats.titleLength < 30 || stats.titleLength > 60) score -= 15;
  if (stats.metaDescLength < 70 || stats.metaDescLength > 160) score -= 15;
  if (stats.h2Count === 0) score -= 15;
  if (stats.imagesMissingAlt > 0) score -= 10;
  if (stats.wordCount < 300) score -= 15;
  if (stats.faqCount === 0) score -= 5;
  if (!stats.schemaTypes.length) score -= 10;
  if (stats.internalLinks === 0) score -= 5;
  return Math.max(0, Math.min(100, score));
}

export function contentAuditFromHtml(url: string, html: string): ContentAuditStats {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? strip(titleMatch[1]) : '';
  const metas = [...html.matchAll(/<meta\s[^>]*>/gi)].map((match) => attrs(match[0]));
  const description = metas.find((item) => (item.name || '').toLowerCase() === 'description');
  const meta = description ? (description.content || '').trim() : '';
  const bodyHtml = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const text = strip(bodyHtml);
  const host = hostOf(url);
  const internal = new Set<string>();
  const external = new Set<string>();
  for (const match of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)["']/gi)) {
    try {
      const target = new URL(match[1], url);
      if (!/^https?:$/i.test(target.protocol)) continue;
      const targetHost = target.hostname.replace(/^www\./, '');
      target.hash = '';
      if (targetHost === host) internal.add(target.href.replace(/\/$/, ''));
      else external.add(target.href.replace(/\/$/, ''));
    } catch {
      /* skip bad href */
    }
  }
  const imgs = [...html.matchAll(/<img\s[^>]*>/gi)].map((match) => attrs(match[0]));
  const schemaTypes = schemaTypesOf(html);
  const stats = {
    url,
    h2Count: [...html.matchAll(/<h2[\s>]/gi)].length,
    imageCount: imgs.length,
    imagesMissingAlt: imgs.filter((item) => !('alt' in item) || !item.alt.trim()).length,
    internalLinks: internal.size,
    externalLinks: external.size,
    faqCount: faqCountOf(html, schemaTypes),
    titleLength: title.length,
    metaDescLength: meta.length,
    wordCount: text ? text.split(' ').length : 0,
    schemaTypes,
    pageType: pageTypeOf(url),
  };
  return { ...stats, qualityScore: contentQualityScore(stats) };
}
