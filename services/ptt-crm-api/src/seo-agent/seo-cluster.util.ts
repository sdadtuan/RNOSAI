export interface KeywordRow {
  keyword: string;
  industry?: string | null;
  source?: string;
  searchVolume?: number | null;
  keywordDifficulty?: number | null;
  impressions?: number | null;
  position?: number | null;
  bestPage?: string | null;
  embedding?: number[] | null;
  brandNames?: string[];
  domain?: string;
  baseUrl?: string;
}

export interface KeywordCluster {
  clusterKey: string;
  label: string;
  intent: string;
  industry: string | null;
  mainKeyword: string;
  keywordCount: number;
  keywords: Array<Record<string, unknown>>;
  totalVolume: number | null;
  avgDifficulty: number | null;
  gscImpressions: number;
  targetUrl: string;
  action: 'create' | 'optimize';
  pageType: string;
  priorityScore: number;
  method: 'embedding' | 'lexical';
}

const SIM = 0.78;
const SIM_LEX = 0.5;
const MAX_CLUSTER = 40;

function slug(value: string): string {
  return String(value).toLowerCase().replace(/đ/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70);
}

function toks(value: string): Set<string> {
  return new Set(String(value).toLowerCase().split(/\s+/).filter(Boolean));
}

function jac(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const token of a) if (b.has(token)) inter += 1;
  return inter / ((a.size + b.size - inter) || 1);
}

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

const INTENT: Array<[string, RegExp]> = [
  ['transactional', /(giá|bao nhiêu|báo giá|chi phí|mua |thuê|đặt |dịch vụ|trọn gói|giá rẻ|ưu đãi|khuyến mãi)/],
  ['informational', /(là gì|cách |hướng dẫn|tại sao|vì sao|bao lâu|có nên|kinh nghiệm|lưu ý|quy trình|ví dụ|khái niệm)/],
  ['commercial', /(tốt nhất|top |so sánh|review|đánh giá|uy tín|nên chọn|công ty|đơn vị|mẫu |chuyên nghiệp)/],
];

function intentOf(keyword: string): string {
  for (const [name, pattern] of INTENT) if (pattern.test(`${keyword} `)) return name;
  return 'commercial';
}

export function clusterKeywords(rows: KeywordRow[], urlPattern?: Record<string, string>): KeywordCluster[] {
  const prepared = rows.filter((row) => row.keyword).map((row) => ({
    ...row,
    vector: row.embedding && row.embedding.length ? unit(row.embedding) : null,
    tokens: toks(row.keyword),
    weight: Number(row.searchVolume) || Number(row.impressions) || 0,
  })).sort((a, b) => b.weight - a.weight || a.keyword.localeCompare(b.keyword));
  const clusters: Array<{ head: typeof prepared[number]; items: Array<typeof prepared[number] & { sim: number }>; cs: number[] | null; cn: number[] | null }> = [];
  for (const row of prepared) {
    let best: (typeof clusters)[number] | null = null;
    let bestScore = -1;
    for (const cluster of clusters) {
      if (cluster.items.length >= MAX_CLUSTER) continue;
      const useVector = Boolean(row.vector && cluster.cn);
      const score = useVector && row.vector && cluster.cn ? dot(row.vector, cluster.cn) : jac(row.tokens, cluster.head.tokens);
      if (score >= (useVector ? SIM : SIM_LEX) && score > bestScore) {
        bestScore = score;
        best = cluster;
      }
    }
    if (best) {
      best.items.push({ ...row, sim: bestScore });
      if (row.vector && best.cs) {
        row.vector.forEach((value, index) => { best!.cs![index] += value; });
        best.cn = unit(best.cs);
      }
    } else {
      clusters.push({
        head: row,
        items: [{ ...row, sim: 1 }],
        cs: row.vector ? row.vector.slice() : null,
        cn: row.vector,
      });
    }
  }
  const out: KeywordCluster[] = clusters.map((cluster) => {
    const keywords = cluster.items;
    const main = cluster.head;
    const counts: Record<string, number> = {};
    keywords.forEach((item) => {
      const intent = intentOf(item.keyword);
      counts[intent] = (counts[intent] || 0) + (item.weight || 1);
    });
    let intent = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
    const brands = (main.brandNames || []).map((name) => String(name).toLowerCase()).filter(Boolean);
    if (keywords.some((item) => brands.some((brand) => item.keyword.toLowerCase().includes(brand)))) intent = 'brand';
    const pages: Record<string, number> = {};
    keywords.forEach((item) => {
      if (item.bestPage) pages[item.bestPage] = (pages[item.bestPage] || 0) + (Number(item.impressions) || 0);
    });
    const existing = Object.entries(pages).sort((a, b) => b[1] - a[1])[0];
    const pattern = urlPattern?.[intent === 'brand' ? 'commercial' : intent] || (intent === 'informational' ? '/blog/{slug}' : '/{slug}');
    const volume = keywords.reduce((sum, item) => sum + (Number(item.searchVolume) || 0), 0);
    const difficulties = keywords.filter((item) => item.keywordDifficulty != null);
    const difficulty = difficulties.length
      ? Math.round(difficulties.reduce((sum, item) => sum + Number(item.keywordDifficulty), 0) / difficulties.length)
      : null;
    const impressions = keywords.reduce((sum, item) => sum + (Number(item.impressions) || 0), 0);
    const multiplier = intent === 'transactional' ? 1.3 : intent === 'commercial' ? 1.1 : 1;
    const base = String(main.baseUrl || '').replace(/\/$/, '');
    return {
      clusterKey: slug(main.keyword),
      label: main.keyword,
      intent,
      industry: keywords.find((item) => item.industry)?.industry ?? null,
      mainKeyword: main.keyword,
      keywordCount: keywords.length,
      keywords: keywords.map((item) => ({
        keyword: item.keyword,
        source: item.source,
        volume: item.searchVolume,
        kd: item.keywordDifficulty,
        impr: item.impressions,
        pos: item.position,
        sim: Math.round(item.sim * 100) / 100,
      })),
      totalVolume: volume || null,
      avgDifficulty: difficulty,
      gscImpressions: impressions,
      targetUrl: existing ? existing[0] : `${base}${pattern.replace('{slug}', slug(main.keyword))}`,
      action: existing ? 'optimize' : 'create',
      pageType: intent === 'informational' ? 'blog' : 'pseo',
      priorityScore: Math.round((volume || impressions || 1) * (1 - (difficulty === null ? 50 : difficulty) / 100) * multiplier * 10) / 10,
      method: cluster.cn ? 'embedding' : 'lexical',
    };
  });
  out.sort((a, b) => b.priorityScore - a.priorityScore);
  return out;
}
