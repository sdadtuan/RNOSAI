import { sameSiteHost, SeoHttp } from './seo-http';
import { isSitemapIndex } from './seo-audit.rules';

export const SITEMAP_XML_MAX_BYTES = 2_000_000;
export const SITEMAP_XML_MAX_URLS = 5000;
export const SITEMAP_XML_MAX_CHILDREN = 50;
export const SITEMAP_XML_TIMEOUT_MS = 20000;
export const SITEMAP_XML_MAX_DEPTH = 2;

export interface SitemapXmlEntry {
  url: string;
  lastmod: string | null;
}

export interface CollectedSitemapUrls {
  urls: SitemapXmlEntry[];
  truncated: boolean;
  fetched: string[];
}

function decode(value: string): string {
  return value.replace(/&amp;/g, '&').trim();
}

function blocks(xml: string, tag: 'url' | 'sitemap'): string[] {
  const pattern = new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi');
  return xml.match(pattern) ?? [];
}

function tagText(block: string, tag: string): string | null {
  const match = block.match(new RegExp(`<${tag}>\\s*([^<]+?)\\s*<\\/${tag}>`, 'i'));
  return match ? decode(match[1]) : null;
}

/** Parse a sitemap index or a urlset. lastmod is kept when the XML has it. */
export function parseSitemapXml(xml: string): { index: boolean; entries: SitemapXmlEntry[] } {
  const index = isSitemapIndex(xml);
  const entries: SitemapXmlEntry[] = [];
  for (const block of blocks(xml, index ? 'sitemap' : 'url')) {
    const loc = tagText(block, 'loc');
    if (!loc) continue;
    entries.push({ url: loc, lastmod: tagText(block, 'lastmod') });
  }
  return { index, entries };
}

export async function collectSitemapUrls(input: {
  http: SeoHttp;
  startUrl: string;
  baseUrl: string;
  maxBytes?: number;
  maxUrls?: number;
  maxChildren?: number;
  timeoutMs?: number;
}): Promise<CollectedSitemapUrls> {
  const maxBytes = input.maxBytes ?? SITEMAP_XML_MAX_BYTES;
  const maxUrls = input.maxUrls ?? SITEMAP_XML_MAX_URLS;
  const maxChildren = input.maxChildren ?? SITEMAP_XML_MAX_CHILDREN;
  const timeoutMs = input.timeoutMs ?? SITEMAP_XML_TIMEOUT_MS;
  const urls: SitemapXmlEntry[] = [];
  const seen = new Set<string>();
  const fetched: string[] = [];
  let truncated = false;

  const visit = async (sitemapUrl: string, depth: number): Promise<void> => {
    if (!sameSiteHost(sitemapUrl, input.baseUrl)) throw new Error('sitemap_host_denied');
    const response = await input.http({
      url: sitemapUrl,
      method: 'GET',
      timeoutMs,
      headers: { 'user-agent': 'PTT-SEO-Agent' },
    });
    if (response.status === 429 || response.status >= 500) throw new Error(`sitemap_xml_http_${response.status}`);
    if (response.status >= 400) throw new Error(`sitemap_xml_http_${response.status}`);
    if (Buffer.byteLength(response.body, 'utf8') > maxBytes) throw new Error('sitemap_xml_too_large');
    fetched.push(sitemapUrl);
    const parsed = parseSitemapXml(response.body);
    if (parsed.index) {
      if (depth >= SITEMAP_XML_MAX_DEPTH) return;
      for (const child of parsed.entries.slice(0, maxChildren)) {
        await visit(child.url, depth + 1);
        if (urls.length >= maxUrls) {
          truncated = true;
          return;
        }
      }
      return;
    }
    for (const entry of parsed.entries) {
      if (!sameSiteHost(entry.url, input.baseUrl)) continue;
      if (seen.has(entry.url)) continue;
      if (urls.length >= maxUrls) {
        truncated = true;
        return;
      }
      seen.add(entry.url);
      urls.push(entry);
    }
  };

  await visit(input.startUrl, 0);
  return { urls, truncated, fetched };
}
