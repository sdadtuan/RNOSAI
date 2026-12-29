import { serpProvider, serpStubMode } from './seo-ranks.constants';
import { serpUnconfiguredMessage } from '../seo-common/seo-uat-consolidated';

export function stubSerpResults(phrase: string, domainHint = ''): Array<{
  position: number;
  title: string;
  url: string;
  snippet: string;
}> {
  const base = domainHint || 'example.com';
  return [
    { position: 1, title: `${phrase} — Top result`, url: `https://${base}/`, snippet: 'Stub SERP #1' },
    { position: 2, title: `Guide: ${phrase}`, url: 'https://competitor-a.com/p', snippet: 'Stub SERP #2' },
    { position: 3, title: `${phrase} FAQ`, url: 'https://competitor-b.com/faq', snippet: 'Stub SERP #3' },
  ];
}

export function domainMatch(url: string, domainHint: string): boolean {
  if (!url || !domainHint) return false;
  try {
    const host = new URL(url.includes('://') ? url : `https://${url}`).hostname.toLowerCase();
    const hint = domainHint.toLowerCase().replace(/^https?:\/\//, '').split('/')[0] ?? '';
    return host.includes(hint) || host.endsWith(`.${hint}`);
  } catch {
    return false;
  }
}

export function positionForDomain(
  results: Array<{ position?: number; url?: string }>,
  domainHint: string,
): { position: number | null; url: string } {
  for (const row of results) {
    const url = String(row.url ?? '');
    if (domainMatch(url, domainHint)) {
      const pos = row.position;
      return { position: pos != null && Number.isFinite(Number(pos)) ? Number(pos) : null, url };
    }
  }
  return { position: null, url: '' };
}

export async function fetchSerpResults(
  phrase: string,
  domainHint = '',
): Promise<{ results: Array<{ position: number; title: string; url: string; snippet: string }>; source: string; error?: string }> {
  if (serpStubMode()) {
    return { results: [], source: 'unconfigured', error: serpUnconfiguredMessage() };
  }
  const provider = serpProvider();
  if (provider === 'serpapi') {
    const key = (process.env.SERPAPI_API_KEY ?? process.env.PTT_SERPAPI_API_KEY ?? '').trim();
    const url = `https://serpapi.com/search.json?engine=google&q=${encodeURIComponent(phrase)}&api_key=${encodeURIComponent(key)}&hl=vi&gl=vn`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!resp.ok) throw new Error(`serpapi_http_${resp.status}`);
    const payload = (await resp.json()) as { organic_results?: Array<Record<string, unknown>> };
    const results = (payload.organic_results ?? []).map((row, index) => ({
      position: Number(row.position ?? index + 1),
      title: String(row.title ?? ''),
      url: String(row.link ?? ''),
      snippet: String(row.snippet ?? ''),
    }));
    return { results, source: 'serpapi' };
  }
  if (provider === 'dataforseo') {
    const login = (process.env.DATAFORSEO_LOGIN ?? process.env.PTT_DATAFORSEO_LOGIN ?? '').trim();
    const password = (process.env.DATAFORSEO_PASSWORD ?? process.env.PTT_DATAFORSEO_PASSWORD ?? '').trim();
    const auth = Buffer.from(`${login}:${password}`).toString('base64');
    const resp = await fetch('https://api.dataforseo.com/v3/serp/google/organic/live/regular', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ keyword: phrase, location_code: 2704, language_code: 'vi' }]),
      signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) throw new Error(`dataforseo_http_${resp.status}`);
    const payload = (await resp.json()) as { tasks?: Array<{ result?: Array<{ items?: Array<Record<string, unknown>> }> }> };
    const items = payload.tasks?.[0]?.result?.[0]?.items ?? [];
    const results = items
      .filter((row) => String(row.type ?? '') === 'organic' || row.url)
      .map((row, index) => ({
        position: Number(row.rank_absolute ?? row.rank_group ?? index + 1),
        title: String(row.title ?? ''),
        url: String(row.url ?? ''),
        snippet: String(row.description ?? ''),
      }));
    return { results, source: 'dataforseo' };
  }
  void domainHint;
  return { results: [], source: 'unconfigured', error: serpUnconfiguredMessage() };
}
