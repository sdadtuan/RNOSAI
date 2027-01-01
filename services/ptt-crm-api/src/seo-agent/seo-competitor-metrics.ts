export const TRAFFIC_LABEL = 'Lưu lượng ước tính (DataForSEO Labs)';

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

export function domainInTop10(top10: unknown, domain: string): number | null {
  if (!Array.isArray(top10)) return null;
  const wanted = domain.replace(/^www\./, '').toLowerCase();
  for (let index = 0; index < Math.min(top10.length, 10); index += 1) {
    const host = hostOf(String(top10[index] ?? ''));
    if (host === wanted || host.endsWith(`.${wanted}`)) return index + 1;
  }
  return null;
}

/** D9. A gap exists when an approved competitor is in the stored top 10 and the client is not. */
export function keywordGaps(input: {
  keyword: string;
  clientDomain: string;
  clientRank: number | null;
  top10: unknown;
  approvedDomains: string[];
  checkDate: string;
}): Array<{ keyword: string; clientRank: number | null; competitorDomain: string; competitorPosition: number; checkDate: string }> {
  const clientHit = domainInTop10(input.top10, input.clientDomain);
  if (clientHit != null) return [];
  const out = [];
  for (const domain of input.approvedDomains) {
    const position = domainInTop10(input.top10, domain);
    if (position == null) continue;
    out.push({
      keyword: input.keyword,
      clientRank: input.clientRank,
      competitorDomain: domain,
      competitorPosition: position,
      checkDate: input.checkDate,
    });
  }
  return out;
}

export function parseTrafficEtv(body: string): { etv: number | null; costUsd: number | null } {
  try {
    const json = JSON.parse(body) as {
      tasks?: Array<{ cost?: number; result?: Array<{ metrics?: { organic?: { etv?: unknown } }; items?: Array<{ metrics?: { organic?: { etv?: unknown } } }> }> }>;
    };
    const task = json.tasks?.[0];
    const result = task?.result?.[0];
    const raw = result?.metrics?.organic?.etv ?? result?.items?.[0]?.metrics?.organic?.etv;
    const etv = raw == null || raw === '' ? null : Number(raw);
    return { etv: etv != null && Number.isFinite(etv) ? etv : null, costUsd: task?.cost == null ? null : Number(task.cost) };
  } catch {
    return { etv: null, costUsd: null };
  }
}
