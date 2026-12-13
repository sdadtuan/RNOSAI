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
