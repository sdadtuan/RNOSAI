/** HTTPS from a WF01 crawl row. Null when the URL cannot be parsed. */
export function httpsFromCrawl(url: string, redirectTo: string | null): boolean | null {
  try {
    const start = new URL(url);
    if (start.protocol !== 'http:' && start.protocol !== 'https:') return null;
    if (!redirectTo) return start.protocol === 'https:';
    const end = new URL(redirectTo, url);
    return end.protocol === 'https:';
  } catch {
    return null;
  }
}
