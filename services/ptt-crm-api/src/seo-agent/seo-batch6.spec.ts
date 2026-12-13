import { NotFoundException } from '@nestjs/common';
import { summariseGeo } from './seo-geo.util';
import { hostMatchesBrand, executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { SeoAgentService } from './seo-agent.service';
import { SEO_MODEL_OPENAI } from './seo-pricing';

const site: SeoSiteContext = {
  id: 'site-1',
  domain: 'pttstore.com',
  baseUrl: 'https://pttstore.com',
  sitemapUrl: null,
  gscProperty: null,
  industry: 'spa',
  brandNames: ['PTT'],
  brandDomains: ['pttstore.com'],
  competitors: [{ name: 'Rival', domain: 'rival.test' } as SeoSiteContext['competitors'][number] & { domain: string }],
  ownerAuthorized: true,
  maxUrls: 20,
  name: 'PTT',
  urlPattern: '/dich-vu/{slug}',
};

function store(extra: Partial<SeoWorkStore> = {}): SeoWorkStore {
  return {
    pages: [{ url: 'https://pttstore.com/a', title: 'A', h1: 'A', excerpt: 'noi dung a', inlinks: 1, isOrphan: false, textExcerpt: 'noi dung a' }],
    prompts: [{ id: 'p1', promptText: 'Spa nào tốt?' }],
    seeds: [{ keyword: 'spa da nang' }],
    entity: null,
    auditCodes: [],
    issues: [],
    ranks: [],
    geo: [],
    proposalsPending: 0,
    customerName: 'PTT',
    knownPages: ['https://pttstore.com/a'],
    ...extra,
  };
}

const allow = () => ({ allow: true as const, warn: false });
const keys = { SEO_OPENAI_API_KEY: 'k', SEO_GEMINI_API_KEY: 'k', SEO_PERPLEXITY_API_KEY: 'k', SEO_DATAFORSEO_LOGIN: 'l', SEO_DATAFORSEO_PASSWORD: 'p' };

describe('batch 6 node correctness', () => {
  it('matches a brand host and not a lookalike substring', () => {
    expect(hostMatchesBrand('https://pttstore.com/a', ['pttstore.com'])).toBe(true);
    expect(hostMatchesBrand('https://notpttstore.com/a', ['pttstore.com'])).toBe(false);
  });

  it('computes share of voice from stored GEO rows', () => {
    const summary = summariseGeo([
      { brandMentioned: true, ownDomainCited: true, citationDomains: ['pttstore.com'], competitorsMentioned: ['Rival'], sentiment: 'negative' },
      { brandMentioned: false, ownDomainCited: false, citationDomains: ['rival.test'], competitorsMentioned: ['Rival'], sentiment: 'neutral' },
    ]);
    expect(summary.mention_rate).toBe(0.5);
    expect(summary.share_of_voice.find((row) => row.name === 'Rival')?.share).toBeCloseTo(2 / 3);
    expect(summary.sentiment.negative).toBe(1);
  });

  it('caps on-page at 60 pages and reserves each chunk', async () => {
    const calls: string[] = [];
    let budgets = 0;
    const pages = Array.from({ length: 61 }, (_item, index) => ({
      url: `https://pttstore.com/${index}`, title: 'T', h1: 'H', excerpt: 'text', inlinks: 0, isOrphan: false, textExcerpt: 'text',
    }));
    const result = await executeSeoNode({
      nodeType: 'seo_onpage_audit',
      config: {},
      site,
      store: store({ pages, knownPages: pages.map((page) => page.url) }),
      env: keys,
      sleep: async () => undefined,
      budget: () => { budgets += 1; return allow(); },
      http: async (req) => {
        calls.push(req.url);
        const body = JSON.parse(req.body || '{}') as { response_format?: { type?: string }; messages?: Array<{ content?: string }> };
        expect(body.response_format?.type).toBe('json_object');
        expect(body.messages?.[0]?.content).toContain('E-E-A-T');
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: '{"issues":[{"code":"THIN","severity":"low","message":"Mỏng","suggestion":"Viết thêm"}]}' } }] }) };
      },
    });
    expect(result.status).toBe('ok');
    expect(calls).toHaveLength(12);
    expect(budgets).toBeGreaterThan(12);
    const issues = result.output.issues as unknown[];
    expect(issues.length).toBe(12);
  });

  it('keeps a partial on-page result when a later chunk is over budget', async () => {
    let budgets = 0;
    const pages = Array.from({ length: 6 }, (_item, index) => ({
      url: `https://pttstore.com/${index}`, title: 'T', excerpt: 'text', inlinks: 0, isOrphan: false, textExcerpt: 'text',
    }));
    const result = await executeSeoNode({
      nodeType: 'seo_onpage_audit',
      config: {},
      site,
      store: store({ pages }),
      env: keys,
      budget: () => {
        budgets += 1;
        return budgets < 3 ? allow() : { allow: false, reason: 'daily', tier: 'global' };
      },
      http: async () => ({ status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: '{"issues":[{"code":"T","severity":"low","message":"m","suggestion":"s"}]}' } }] }) }),
    });
    expect(result.status).toBe('waiting_budget');
    expect((result.output.issues as unknown[]).length).toBe(1);
  });

  it('asks OpenAI for web search, Gemini for grounding, and reads Perplexity citations', async () => {
    const bodies: string[] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_geo_visibility',
      config: { engines: ['openai', 'gemini', 'perplexity'] },
      site,
      store: store(),
      env: keys,
      sleep: async () => undefined,
      budget: allow,
      http: async (req) => {
        bodies.push(req.body || '');
        if (req.url.includes('openai.com/v1/responses')) {
          return { status: 200, headers: {}, body: JSON.stringify({ output_text: 'PTT được nhắc https://pttstore.com/a', usage: { input_tokens: 10, output_tokens: 10 } }) };
        }
        if (req.url.includes('generativelanguage')) {
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'PTT' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://pttstore.com/b', title: 'PTT' } }] } }] }) };
        }
        if (req.url.includes('perplexity')) {
          return { status: 200, headers: {}, body: JSON.stringify({ citations: ['https://rival.test/x'], choices: [{ message: { content: 'Rival' } }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: '{"sentiment":"negative"}' } }] }) };
      },
    });
    expect(result.status).toBe('ok');
    expect(bodies.some((body) => body.includes('web_search') && body.includes('VN'))).toBe(true);
    expect(bodies.some((body) => body.includes('google_search'))).toBe(true);
    const rows = result.output.results as Array<{ engine: string; citationUrls: string[]; webSearchUsed: boolean; sentiment: string | null }>;
    expect(rows.find((row) => row.engine === 'perplexity')?.citationUrls).toEqual(['https://rival.test/x']);
    expect(rows.every((row) => row.webSearchUsed)).toBe(true);
    expect(rows.find((row) => row.engine === 'openai')?.sentiment).toBe('negative');
    expect(bodies.some((body) => body.includes(SEO_MODEL_OPENAI))).toBe(true);
  });

  it('does not call an engine when its cap is missing', async () => {
    let calls = 0;
    const result = await executeSeoNode({
      nodeType: 'seo_geo_visibility',
      config: { engines: ['openai'] },
      site,
      store: store(),
      env: keys,
      budget: () => ({ allow: false, reason: 'unconfigured', tier: 'global' }),
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(result.status).toBe('waiting_budget');
    expect(calls).toBe(0);
  });

  it('writes an API error row and continues', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_geo_visibility',
      config: { engines: ['perplexity'] },
      site,
      store: store({ prompts: [{ id: 'p1', promptText: 'a' }, { id: 'p2', promptText: 'b' }] }),
      env: keys,
      sleep: async () => undefined,
      budget: allow,
      http: async () => ({ status: 500, headers: {}, body: '' }),
    });
    expect(result.status).toBe('ok');
    const rows = result.output.results as Array<{ error: string | null }>;
    expect(rows).toHaveLength(2);
    expect(rows[0].error).toContain('[API_ERROR]');
  });

  it('tracks one keyword per request and skips a keyword measured today', async () => {
    const bodies: Array<Record<string, unknown>[]> = [];
    const result = await executeSeoNode({
      nodeType: 'seo_rank_tracking',
      config: {},
      site,
      store: store({
        seeds: [],
        ranks: [{ keyword: 'spa da nang', rank: 4, previous: null }],
        measuredToday: ['đã đo'],
        rankKeywords: [
          { id: '1', keyword: 'đã đo', targetUrl: null, device: 'mobile', depth: 10, locationCode: 2704, languageCode: 'vi' },
          { id: '2', keyword: 'spa da nang', targetUrl: 'https://pttstore.com/spa', device: 'mobile', depth: 10, locationCode: 2704, languageCode: 'vi' },
        ],
      }),
      env: keys,
      sleep: async () => undefined,
      budget: allow,
      http: async (req) => {
        const body = JSON.parse(req.body || '[]') as Array<Record<string, unknown>>;
        bodies.push(body);
        return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ data: { keyword: 'spa da nang' }, result: [{ cost: 0.004, items: [{ type: 'organic', rank_absolute: 12, url: 'https://notpttstore.com/spa' }, { type: 'organic', rank_absolute: 2, url: 'https://pttstore.com/spa' }] }] }] }) };
      },
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toHaveLength(1);
    expect(bodies[0][0].device).toBe('mobile');
    expect(bodies[0][0].depth).toBe(10);
    const row = (result.output.rows as Array<{ rank: number; url: string; previous: number; targetMatch: boolean }>)[0];
    expect(row.rank).toBe(2);
    expect(row.url).toBe('https://pttstore.com/spa');
    expect(row.previous).toBe(4);
    expect(row.targetMatch).toBe(true);
    expect(result.costs[0].costUsd).toBeCloseTo(0.004);
  });

  it('skips a brief when no cluster is waiting and does not call HTTP', async () => {
    let calls = 0;
    const result = await executeSeoNode({
      nodeType: 'seo_content_brief',
      config: {},
      site,
      store: store({ clusters: [] }),
      env: keys,
      budget: allow,
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(result.status).toBe('ok');
    expect(result.output.skipped).toBe('no_cluster');
    expect(calls).toBe(0);
  });

  it('does not call DataForSEO when keyword metrics are fresher than 30 days', async () => {
    let calls = 0;
    const result = await executeSeoNode({
      nodeType: 'seo_keyword_research',
      config: {},
      site,
      store: store({ freshKeywords: ['spa da nang'], seeds: [{ keyword: 'spa da nang' }] }),
      env: keys,
      budget: allow,
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(result.status).toBe('ok');
    expect(calls).toBe(0);
    const cluster = (result.output.clusters as Array<{ targetUrl: string; action: string }>)[0];
    expect(cluster.action).toBe('create');
    expect(cluster.targetUrl).toContain('/dich-vu/');
  });

  it('hides another client from the GEO summary', async () => {
    const service = new SeoAgentService({ getSite: async () => ({ id: '11111111-1111-4111-8111-111111111111', client_id: 'other' }) } as never, {} as never);
    await expect(service.geoSummary('11111111-1111-4111-8111-111111111111', { restricted: true, allowedClientIds: ['mine'] }, '7')).rejects.toBeInstanceOf(NotFoundException);
  });
});
