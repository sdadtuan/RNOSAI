import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { summariseGeo } from './seo-geo.util';
import { hostMatchesBrand, executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { SeoAgentService } from './seo-agent.service';
import { dispatchSeoHttp, redactSecrets } from './seo-http';
import { emitSeoItems } from './seo-emit';
import { SeoAgentRepository } from './seo-agent.repository';
import { SEO_ESTIMATE_USD } from './seo-providers';
import { OPENAI_WEB_SEARCH_USD_PER_CALL, SEO_MODEL_OPENAI } from './seo-pricing';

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
          return { status: 200, headers: {}, body: JSON.stringify({ output_text: 'PTT được nhắc', usage: { input_tokens: 10, output_tokens: 10 }, output: [{ content: [{ annotations: [{ type: 'url_citation', url: 'https://pttstore.com/cited', title: 'PTT' }] }] }] }) };
        }
        if (req.url.includes('generativelanguage')) {
          expect(req.url).not.toContain('key=');
          expect(req.headers?.['x-goog-api-key']).toBe('k');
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
    expect(rows.find((row) => row.engine === 'openai')?.citationUrls).toEqual(['https://pttstore.com/cited']);
    const openaiSpent = result.costs.filter((cost) => cost.provider === 'openai').reduce((sum, cost) => sum + cost.costUsd, 0);
    expect(openaiSpent).toBeGreaterThan(OPENAI_WEB_SEARCH_USD_PER_CALL);
    expect(bodies.some((body) => body.includes(SEO_MODEL_OPENAI))).toBe(true);
  });

  it('reserves at least the actual cost of one OpenAI GEO call', async () => {
    const reserved: number[] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_geo_visibility',
      config: { engines: ['openai'] },
      site,
      store: store({ prompts: [{ id: 'p1', promptText: 'Spa nào?' }] }),
      env: keys,
      sleep: async () => undefined,
      budget: (provider, costUsd) => {
        if (provider === 'openai') reserved.push(costUsd);
        return allow();
      },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ output_text: 'mot cau tra loi', usage: { input_tokens: 500, output_tokens: 400 } }),
      }),
    });
    const actual = result.costs.filter((cost) => cost.provider === 'openai').reduce((sum, cost) => sum + cost.costUsd, 0);
    expect(actual).toBeGreaterThanOrEqual(OPENAI_WEB_SEARCH_USD_PER_CALL);
    expect(reserved.length).toBeGreaterThan(0);
    expect(Math.min(...reserved)).toBeGreaterThanOrEqual(actual);
    expect(SEO_ESTIMATE_USD.openai).toBeGreaterThanOrEqual(actual);
  });

  it('keeps the other engines running when one engine is over its cap', async () => {
    const calls: string[] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_geo_visibility',
      config: { engines: ['openai', 'perplexity'] },
      site,
      store: store(),
      env: keys,
      sleep: async () => undefined,
      budget: (provider) => provider === 'openai' ? { allow: false, reason: 'daily', tier: 'global' } : allow(),
      http: async (req) => {
        calls.push(req.url);
        return { status: 200, headers: {}, body: JSON.stringify({ citations: ['https://rival.test/x'], choices: [{ message: { content: 'Rival' } }] }) };
      },
    });
    expect(calls.some((url) => url.includes('perplexity'))).toBe(true);
    expect(calls.some((url) => url.includes('openai.com/v1/responses'))).toBe(false);
    const rows = result.output.results as Array<{ engine: string }>;
    expect(rows.some((row) => row.engine === 'perplexity')).toBe(true);
    expect(rows.some((row) => row.engine === 'openai')).toBe(false);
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
    const cluster = (result.output.clusters as Array<{ targetUrl: string; action: string; totalVolume: number | null }>)[0];
    expect(cluster.action).toBe('create');
    expect(cluster.targetUrl).toContain('/dich-vu/');
  });

  it('persists only freshly fetched keyword metrics and keeps cached volume for priority', async () => {
    const sent: string[][] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_keyword_research',
      config: {},
      site,
      store: store({
        freshKeywords: ['spa da nang'],
        cachedMetrics: [{ keyword: 'spa da nang', searchVolume: 900, keywordDifficulty: 20 }],
        seeds: [{ keyword: 'spa da nang' }, { keyword: 'massage da nang' }],
      }),
      env: keys,
      budget: allow,
      http: async (req) => {
        if (req.url.includes('embeddings')) return { status: 200, headers: {}, body: JSON.stringify({ data: [] }) };
        const body = JSON.parse(req.body || '[]') as Array<{ keywords?: string[] }>;
        if (body[0]?.keywords) sent.push(body[0].keywords);
        if (req.url.includes('bulk_keyword_difficulty')) {
          return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ cost: 0.002, result: [{ items: [{ keyword: 'massage da nang', keyword_difficulty: 15 }] }] }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ cost: 0.002, result: [{ keyword: 'massage da nang', search_volume: 30 }] }] }) };
      },
    });
    expect(sent[0]).toEqual(['massage da nang']);
    const metrics = (result.output.persist as { metrics: Array<{ keyword: string; searchVolume: number | null }> }).metrics;
    expect(metrics.map((row) => row.keyword)).toEqual(['massage da nang']);
    expect(metrics[0].searchVolume).toBe(30);
    const packed = (result.output.clusters as Array<{ keywords: Array<{ keyword: string; volume: number | null }> }>).flatMap((cluster) => cluster.keywords);
    expect(packed.find((row) => row.keyword === 'spa da nang')?.volume).toBe(900);
  });

  it('feeds the brief into the draft and errors when the draft is not JSON', async () => {
    const prompts: string[] = [];
    const result = await executeSeoNode({
      nodeType: 'seo_content_brief',
      config: {},
      site,
      store: store({ clusters: [{ id: 'c1', clusterKey: 'spa', label: 'Spa', mainKeyword: 'spa da nang', intent: 'commercial', keywords: [], targetUrl: null, status: 'proposed', priorityScore: 1 }] }),
      env: keys,
      budget: allow,
      http: async (req) => {
        if (req.url.includes('dataforseo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ cost: 0.002, result: [{ items: [{ type: 'organic', url: 'https://serp.example/a' }] }] }] }) };
        }
        const body = JSON.parse(req.body || '{}') as { response_format?: { type?: string }; messages?: Array<{ content?: string }> };
        prompts.push(body.messages?.[0]?.content || '');
        expect(body.response_format?.type).toBe('json_object');
        if (prompts.length === 1) {
          return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: '{"brief":{"title":"Spa Đà Nẵng","outline":["Mở"]}}' } }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'not-json' } }] }) };
      },
    });
    expect(prompts[1]).toContain('Spa Đà Nẵng');
    expect(prompts[1]).toContain('serp.example');
    expect(result.status).toBe('error');
    expect(result.error).toBe('draft_invalid_json');
    expect(result.costs.some((cost) => cost.provider === 'dataforseo' && cost.costUsd > 0)).toBe(true);
  });

  it('caps seed rank checks and keeps a cost when the SERP body is not JSON', async () => {
    const calls: string[] = [];
    const seeds = Array.from({ length: 101 }, (_item, index) => ({ keyword: `kw ${index}` }));
    const capped = await executeSeoNode({
      nodeType: 'seo_rank_tracking',
      config: {},
      site,
      store: store({ seeds, rankKeywords: [], ranks: [] }),
      env: keys,
      sleep: async () => undefined,
      budget: allow,
      http: async () => {
        calls.push('ok');
        return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ result: [{ cost: 0.002, items: [] }] }] }) };
      },
    });
    expect(calls).toHaveLength(100);
    expect(capped.status).toBe('ok');
    const broken = await executeSeoNode({
      nodeType: 'seo_rank_tracking',
      config: {},
      site,
      store: store({ seeds: [{ keyword: 'spa' }], rankKeywords: [], ranks: [] }),
      env: keys,
      budget: allow,
      http: async () => ({ status: 200, headers: {}, body: 'not-json' }),
    });
    expect(broken.status).toBe('ok');
    expect(broken.costs[0].costUsd).toBeGreaterThan(0);
    expect((broken.output.rows as unknown[])).toHaveLength(0);
  });

  it('hides another client from the GEO summary', async () => {
    const service = new SeoAgentService({ getSite: async () => ({ id: '11111111-1111-4111-8111-111111111111', client_id: 'other' }) } as never, {} as never);
    await expect(service.geoSummary('11111111-1111-4111-8111-111111111111', { restricted: true, allowedClientIds: ['mine'] }, '7')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('emits a brief and a draft approval, and a top-10 drop alert', () => {
    const brief = emitSeoItems({ workflowCode: 'WF11', domain: site.domain, previousScore: null, knownCritical: [] }, {
      targetKeyword: 'spa da nang',
      brief: { outline: ['Mở'], faq: [] },
      draftMd: 'bản nháp cần xem',
    });
    expect(brief.map((item) => item.proposalType)).toEqual(['content_brief', 'content_draft']);
    expect(brief[1].parent).toBe('brief');
    const drop = emitSeoItems({ workflowCode: 'WF15', domain: site.domain, previousScore: null, knownCritical: [] }, {
      rows: [{ keyword: 'spa da nang', previous: 2, rank: 14 }],
    });
    expect(drop[0].kind).toBe('alert');
    expect(drop[0].title).toContain('top 10');
    expect(drop[0].severity).toBe('high');
  });

  it('rejects a bad site config and writes an audit event for a valid one', async () => {
    const siteId = '11111111-1111-4111-8111-111111111111';
    const updates: Array<{ audit?: { actor: string | null; diff: Record<string, unknown> } }> = [];
    const repo = {
      getSite: async () => ({ id: siteId, client_id: null }),
      updateSiteConfig: async (_id: string, input: { audit?: { actor: string | null; diff: Record<string, unknown> } }) => {
        updates.push(input);
        return { id: siteId, max_urls: 40 };
      },
    };
    const service = new SeoAgentService(repo as never);
    const scope = { restricted: false, allowedClientIds: [] as string[] };
    await expect(service.updateSiteConfig(siteId, scope, { max_urls: 0 }, 'ceo@ptt.test')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.updateSiteConfig(siteId, scope, { sitemap_hosts: ['https://cdn.partner.test/map'] }, 'ceo@ptt.test')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.updateSiteConfig(siteId, scope, { brand_domains: ['https://pttstore.com/a'] }, 'ceo@ptt.test')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.updateSiteConfig(siteId, scope, { url_pattern: 'https://evil.test/{slug}' }, 'ceo@ptt.test')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.updateSiteConfig(siteId, scope, { competitors: [{ name: '' }] }, 'ceo@ptt.test')).rejects.toBeInstanceOf(BadRequestException);
    await service.updateSiteConfig(siteId, scope, {
      max_urls: 40,
      sitemap_hosts: ['cdn.partner.test'],
      brand_domains: ['pttstore.com'],
      url_pattern: '/dich-vu/{slug}',
      competitors: [{ name: 'Rival', domain: 'rival.test' }],
    }, 'ceo@ptt.test');
    expect(updates).toHaveLength(1);
    expect(updates[0].audit?.actor).toBe('ceo@ptt.test');
    expect(updates[0].audit?.diff.brand_domains).toEqual(['pttstore.com']);
  });

  it('commits the config change and the audit insert together', async () => {
    const sql: string[] = [];
    const client = {
      query: async (text: string) => {
        sql.push(text);
        if (text.includes('to_regclass')) return { rows: [{ name: 'admin_audit_log' }] };
        if (text.includes('UPDATE')) return { rows: [{ id: '11111111-1111-4111-8111-111111111111' }] };
        return { rows: [] };
      },
      release() {},
    };
    const repo = new SeoAgentRepository({} as never);
    repo.useQueryExecutor({ query: client.query, connect: async () => client } as never);
    await repo.updateSiteConfig('11111111-1111-4111-8111-111111111111', {
      maxUrls: 40,
      audit: { actor: 'ceo@ptt.test', diff: { max_urls: 40 } },
    });
    const updateAt = sql.findIndex((line) => line.includes('UPDATE seo_agent_sites'));
    const insertAt = sql.findIndex((line) => line.includes('INSERT INTO admin_audit_log'));
    expect(sql[0]).toContain('BEGIN');
    expect(updateAt).toBeGreaterThan(0);
    expect(insertAt).toBeGreaterThan(updateAt);
    expect(sql[sql.length - 1]).toContain('COMMIT');
  });
});

describe('paid HTTP logs', () => {
  it('redacts a key in the query string', async () => {
    const logs: string[] = [];
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation((message?: unknown) => { logs.push(String(message ?? '')); });
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('boom key=super-secret-key'));
    try {
      await expect(dispatchSeoHttp({
        url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=super-secret-key',
        timeoutMs: 1000,
      })).rejects.toThrow();
      expect(logs.join('\n')).not.toContain('super-secret-key');
      expect(logs.join('\n')).toContain('key=redacted');
      const masked = redactSecrets('x-goog-api-key: super-secret-key sk-proj-abcdefghi');
      expect(masked).not.toContain('super-secret-key');
      expect(masked).not.toContain('sk-proj-abcdefghi');
      expect(masked).toContain('sk-redacted');
    } finally {
      fetchSpy.mockRestore();
      warn.mockRestore();
    }
  });
});
