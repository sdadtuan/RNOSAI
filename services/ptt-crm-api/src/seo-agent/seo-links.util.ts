export interface LinkPage {
  url: string;
  title?: string;
  h1?: string;
  excerpt?: string;
  inlinks: number;
  isOrphan: boolean;
  embedding?: number[] | null;
}

export interface LinkSuggestion {
  orphanUrl: string;
  sourceUrl: string;
  anchorText: string;
  similarity: number;
  method: 'embedding' | 'lexical';
  rank: number;
  weak: boolean;
  reason: string;
}

const K = 5;
const KMIN = 3;
const MIN_SIM = 0.35;
const MIN_LEX = 0.08;

function unit(vector: number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const scale = Math.sqrt(sum) || 1;
  return vector.map((value) => value / scale);
}

function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

function toks(value: string): Set<string> {
  return new Set(String(value).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 1));
}

function jac(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const token of a) if (b.has(token)) inter += 1;
  return inter / ((a.size + b.size - inter) || 1);
}

function anchorOf(page: LinkPage): string {
  let anchor = String(page.h1 || page.title || '').split(/\s[|\-–—]\s/)[0].replace(/\s+/g, ' ').trim();
  if (anchor.length > 60) anchor = anchor.slice(0, 60).replace(/\s+\S*$/, '');
  return anchor || page.url;
}

export function suggestInternalLinks(pages: LinkPage[]): LinkSuggestion[] {
  const prepared = pages.filter((page) => page.url).map((page) => ({
    ...page,
    vector: page.embedding && page.embedding.length ? unit(page.embedding) : null,
    tokens: toks(`${page.title || ''} ${page.h1 || ''} ${page.excerpt || ''}`),
  }));
  const out: LinkSuggestion[] = [];
  for (const orphan of prepared.filter((page) => page.isOrphan)) {
    const candidates = prepared.filter((page) => page.url !== orphan.url).map((page) => {
      const useVector = Boolean(orphan.vector && page.vector);
      const similarity = useVector && orphan.vector && page.vector ? dot(orphan.vector, page.vector) : jac(orphan.tokens, page.tokens);
      const score = similarity * (1 + Math.log10(1 + page.inlinks) * 0.15) * (page.isOrphan ? 0.8 : 1);
      return { page, similarity, score, method: useVector ? 'embedding' as const : 'lexical' as const, strong: similarity >= (useVector ? MIN_SIM : MIN_LEX) };
    }).sort((a, b) => b.score - a.score);
    let pick = candidates.filter((item) => item.strong).slice(0, K);
    if (pick.length < KMIN) pick = pick.concat(candidates.filter((item) => !item.strong).slice(0, KMIN - pick.length));
    pick.forEach((item, index) => {
      out.push({
        orphanUrl: orphan.url,
        sourceUrl: item.page.url,
        anchorText: anchorOf(orphan),
        similarity: Math.round(item.similarity * 1000) / 1000,
        method: item.method,
        rank: index + 1,
        weak: !item.strong,
        reason: `Liên quan ${item.method === 'embedding' ? 'ngữ nghĩa' : 'từ ngữ'} ${Math.round(item.similarity * 100)}%${item.page.inlinks ? `, trang nguồn có ${item.page.inlinks} inlinks` : ''}${item.strong ? '' : ' (độ liên quan thấp, cân nhắc)'}`,
      });
    });
  }
  return out;
}
