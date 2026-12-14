export interface BrandHit {
  brandMentioned: boolean;
  brandPosition: number | null;
  ownDomainCited: boolean;
  citationUrls: string[];
  citationDomains: string[];
  competitorsMentioned: string[];
  answerExcerpt: string;
}

function low(value: string): string {
  return String(value || '').toLowerCase().normalize('NFC');
}

function domainOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export interface GeoSummaryRow {
  brandMentioned: boolean | null;
  ownDomainCited: boolean | null;
  citationDomains?: string[];
  competitorsMentioned?: string[];
  sentiment?: string | null;
}

export function summariseGeo(rows: GeoSummaryRow[]): {
  results: number;
  mention_rate: number;
  own_domain_citation_rate: number;
  share_of_voice: Array<{ name: string; share: number }>;
  top_domains: Array<{ domain: string; count: number }>;
  sentiment: { positive: number; neutral: number; negative: number };
} {
  const total = rows.length;
  const mentioned = rows.filter((row) => row.brandMentioned === true).length;
  const cited = rows.filter((row) => row.ownDomainCited === true).length;
  const sentiment = { positive: 0, neutral: 0, negative: 0 };
  const domains = new Map<string, number>();
  const voices = new Map<string, number>();
  if (mentioned) voices.set('brand', mentioned);
  for (const row of rows) {
    if (row.sentiment === 'positive' || row.sentiment === 'neutral' || row.sentiment === 'negative') sentiment[row.sentiment] += 1;
    for (const domain of row.citationDomains || []) domains.set(domain, (domains.get(domain) || 0) + 1);
    for (const name of row.competitorsMentioned || []) voices.set(name, (voices.get(name) || 0) + 1);
  }
  const voiceTotal = [...voices.values()].reduce((sum, count) => sum + count, 0) || 1;
  const rate = (count: number) => total ? Math.round((count / total) * 1000) / 1000 : 0;
  return {
    results: total,
    mention_rate: rate(mentioned),
    own_domain_citation_rate: rate(cited),
    share_of_voice: [...voices.entries()].map(([name, count]) => ({ name, share: Math.round((count / voiceTotal) * 1000) / 1000 })).sort((a, b) => b.share - a.share),
    top_domains: [...domains.entries()].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    sentiment,
  };
}

export function detectBrandMention(input: {
  answer: string;
  citations?: string[];
  citationTitles?: string[];
  brandNames?: string[];
  brandDomains?: string[];
  competitors?: Array<{ name: string; aliases?: string[]; domains?: string[] }>;
  apiError?: string;
}): BrandHit {
  const answer = low(input.answer);
  const firstIdx = (names: Array<string | undefined>) => {
    let best = -1;
    names.forEach((name) => {
      if (!name) return;
      const index = answer.indexOf(low(name));
      if (index >= 0 && (best < 0 || index < best)) best = index;
    });
    return best;
  };
  const brandIdx = firstIdx(input.brandNames || []);
  const comps = (input.competitors || []).map((competitor) => ({
    name: competitor.name,
    idx: firstIdx([competitor.name].concat(competitor.aliases || []).concat(competitor.domains || [])),
  })).filter((competitor) => competitor.idx >= 0);
  const domains = [...new Set((input.citations || []).map(domainOf).filter(Boolean).concat(input.citationTitles || []))]
    .filter((domain) => domain !== 'vertexaisearch.cloud.google.com');
  const own = (input.brandDomains || []).some((domain) => domains.some((cited) => cited === domain || cited.endsWith(`.${domain}`)));
  const order = comps.map((competitor) => competitor.idx).concat(brandIdx >= 0 ? [brandIdx] : []).sort((a, b) => a - b);
  const excerpt = `${input.apiError ? `[API_ERROR] ${input.apiError} ` : ''}${String(input.answer || '')}`.slice(0, 1500);
  return {
    brandMentioned: brandIdx >= 0,
    brandPosition: brandIdx >= 0 ? order.indexOf(brandIdx) + 1 : null,
    ownDomainCited: own,
    citationUrls: (input.citations || []).slice(0, 20),
    citationDomains: domains.slice(0, 20),
    competitorsMentioned: comps.map((competitor) => competitor.name),
    answerExcerpt: excerpt,
  };
}
