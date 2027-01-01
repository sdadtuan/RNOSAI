import { DATAFORSEO_USD_PER_AI_OVERVIEW_TASK, DATAFORSEO_USD_PER_TASK } from './seo-pricing';
import { matchAiOverviewBrands, parseAiOverviewSerp } from './seo-ai-overview';
import { SeoAiOverviewService } from './seo-ai-overview.service';
import { previousSeoReportPeriod } from './seo-report-period';

const SITE = '11111111-1111-4111-8111-111111111111';

describe('GĐ3-C AI Overview', () => {
  const previous = process.env.SEO_AI_OVERVIEW_ENABLED;

  afterEach(() => {
    if (previous === undefined) delete process.env.SEO_AI_OVERVIEW_ENABLED;
    else process.env.SEO_AI_OVERVIEW_ENABLED = previous;
  });

  it('uses a SERP reserve that differs from the regular SERP price', () => {
    expect(DATAFORSEO_USD_PER_AI_OVERVIEW_TASK).not.toBe(DATAFORSEO_USD_PER_TASK);
    expect(DATAFORSEO_USD_PER_AI_OVERVIEW_TASK).toBeGreaterThan(DATAFORSEO_USD_PER_TASK);
  });

  it('parses an AI Overview block and a SERP without one', () => {
    const withBlock = parseAiOverviewSerp(JSON.stringify({
      tasks: [{
        status_code: 20000,
        cost: 0.004,
        result: [{
          items: [
            { type: 'organic', url: 'https://other.test' },
            {
              type: 'ai_overview',
              text: 'PTT Store được nhắc cùng Rival.',
              references: [{ url: 'https://example.test/a', domain: 'example.test' }],
            },
          ],
        }],
      }],
    }));
    expect(withBlock?.hasAiOverview).toBe(true);
    expect(withBlock?.citedUrls).toContain('https://example.test/a');
    const without = parseAiOverviewSerp(JSON.stringify({
      tasks: [{ status_code: 20000, cost: 0.004, result: [{ items: [{ type: 'organic', url: 'https://example.test' }] }] }],
    }));
    expect(without?.hasAiOverview).toBe(false);
  });

  it('treats a successful HTTP task error or an empty result as a source error', () => {
    expect(parseAiOverviewSerp(JSON.stringify({
      tasks: [{ status_code: 40501, cost: 0.004, result: [{ items: [{ type: 'organic' }] }] }],
    }))).toBeNull();
    expect(parseAiOverviewSerp(JSON.stringify({
      tasks: [{ status_code: 20000, cost: 0.004, result: [] }],
    }))).toBeNull();
    expect(parseAiOverviewSerp(JSON.stringify({
      tasks: [{ status_code: 20000, cost: 0.004, result: [{}] }],
    }))).toBeNull();
  });

  it('counts an approved competitor and ignores an unapproved one', () => {
    const match = matchAiOverviewBrands({
      text: 'PTT Store và Rival Shop, không tính Pending Rival',
      citedUrls: ['https://www.example.test/a'],
      brandNames: ['PTT Store'],
      brandDomains: ['example.test'],
      competitors: [{ name: 'Rival Shop', domain: 'rival.test' }],
    });
    expect(match.brandMentioned).toBe(true);
    expect(match.brandCited).toBe(true);
    expect(match.competitorsMentioned).toEqual(['Rival Shop']);
  });

  it('stores a no-overview measurement and does not call an LLM', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const saved: Array<Record<string, unknown>> = [];
    const hosts: string[] = [];
    const service = serviceWith({
      saved,
      prompts: ['spa ha noi'],
      profilesReady: true,
      profiles: [{ name: 'Rival Shop', domain: 'rival.test', approval_status: 'approved' }],
    });
    const reserved: number[] = [];
    const ran = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      budget: async (cost) => { reserved.push(cost); return { allow: true }; },
      http: async (req) => {
        hosts.push(new URL(req.url).hostname);
        const body = JSON.parse(String(req.body)) as Array<{ load_async_ai_overview?: boolean; location_code?: number; language_code?: string; device?: string }>;
        expect(body[0]?.load_async_ai_overview).toBe(true);
        expect(body[0]?.location_code).toBe(2704);
        expect(body[0]?.language_code).toBe('vi');
        expect(body[0]?.device).toBe('desktop');
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ tasks: [{ status_code: 20000, cost: 0.0035, result: [{ items: [{ type: 'organic' }] }] }] }),
        };
      },
    });
    expect(ran.status).toBe('ok');
    expect(saved[0]?.has_ai_overview).toBe(false);
    expect(saved[0]?.cost_usd).toBe(0.0035);
    expect(reserved).toEqual([DATAFORSEO_USD_PER_AI_OVERVIEW_TASK]);
    expect(hosts).toEqual(['api.dataforseo.com']);
  });

  it('settles the ledger with the response cost, the reserve when cost is missing, and releases on a thrown call', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const settled: number[] = [];
    const released: number[] = [];
    const budget = async () => ({
      allow: true,
      settle: async (cost: number) => { settled.push(cost); },
      release: async () => { released.push(1); },
    });
    const withCost = serviceWith({ saved: [], prompts: ['spa ha noi'], profilesReady: false, profiles: [] });
    await withCost.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      budget,
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ status_code: 20000, cost: 0.0035, result: [{ items: [{ type: 'organic' }] }] }] }),
      }),
    });
    expect(settled).toEqual([0.0035]);

    settled.length = 0;
    const missingCost = serviceWith({ saved: [], prompts: ['spa ha noi'], profilesReady: false, profiles: [] });
    await missingCost.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      budget,
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ status_code: 20000, result: [{ items: [{ type: 'organic' }] }] }] }),
      }),
    });
    expect(settled).toEqual([DATAFORSEO_USD_PER_AI_OVERVIEW_TASK]);

    const broken = serviceWith({ saved: [], prompts: ['spa ha noi'], profilesReady: false, profiles: [] });
    const failed = await broken.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      budget,
      http: async () => { throw new Error('serp down'); },
    });
    expect(failed.status).toBe('lỗi nguồn');
    expect(released).toEqual([1]);
  });

  it('does not store a no-overview row when HTTP 200 carries a failed task', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const saved: Array<Record<string, unknown>> = [];
    const service = serviceWith({ saved, prompts: ['spa ha noi'], profilesReady: false, profiles: [] });
    const ran = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ tasks: [{ status_code: 40501, status_message: 'Invalid Field', result: null }] }),
      }),
    });
    expect(ran.status).toBe('lỗi nguồn');
    expect(saved).toEqual([]);
  });

  it('stops on budget exhaustion without writing a fake overview', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const saved: Array<Record<string, unknown>> = [];
    let calls = 0;
    const service = serviceWith({ saved, prompts: ['spa ha noi'], profilesReady: false, profiles: [] });
    const ran = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      budget: async () => ({ allow: false, reason: 'vượt ngân sách' }),
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(ran.status).toBe('vượt ngân sách');
    expect(calls).toBe(0);
    expect(saved).toEqual([]);
  });

  it('does not call SERP when the flag is off or the table is missing', async () => {
    let calls = 0;
    const http = async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; };
    delete process.env.SEO_AI_OVERVIEW_ENABLED;
    const off = serviceWith({ saved: [], prompts: ['spa'], profilesReady: false, profiles: [] });
    expect((await off.runJob({ customerId: '5', period: '2026-12', env: {}, http })).status).toBe('tắt cờ');
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const missing = serviceWith({ saved: [], prompts: ['spa'], profilesReady: false, profiles: [], table: false });
    expect((await missing.runJob({ customerId: '5', period: '2026-12', env: {}, http })).reason).toBe('bảng AI Overview chưa có');
    expect(calls).toBe(0);
  });

  it('does not count an unapproved competitor profile', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const saved: Array<Record<string, unknown>> = [];
    const service = serviceWith({
      saved,
      prompts: ['spa ha noi'],
      profilesReady: true,
      profiles: [
        { name: 'Rival Shop', domain: 'rival.test', approval_status: 'approved' },
        { name: 'Pending Rival', domain: 'pending.test', approval_status: 'pending' },
      ],
    });
    await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_DATAFORSEO_LOGIN: 'login', SEO_DATAFORSEO_PASSWORD: 'pass' },
      http: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          tasks: [{
            status_code: 20000,
            cost: 0.004,
            result: [{ items: [{ type: 'ai_overview', text: 'PTT Store, Rival Shop và Pending Rival', references: [{ url: 'https://example.test/x' }] }] }],
          }],
        }),
      }),
    });
    expect(saved[0]?.competitors_mentioned).toEqual(['Rival Shop']);
    expect(saved[0]?.brand_mentioned).toBe(true);
    expect(saved[0]?.brand_cited).toBe(true);
  });

  it('warns on a small sample and does not invent a rate when nothing was checked', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const service = serviceWith({
      saved: [
        { query: 'spa ha noi', source: 'serp', has_ai_overview: true, checked_at: '2026-12-02' },
        { query: 'spa quan 1', source: 'serp', has_ai_overview: false, checked_at: '2026-12-02' },
      ],
      prompts: [],
      profilesReady: false,
      profiles: [],
    });
    const screen = await service.readAiOverviewForReport('5', '');
    expect(screen.period).toBe(previousSeoReportPeriod());
    expect(screen.smallSample).toBe(true);
    expect(screen.smallSampleNote).toBe('mẫu nhỏ: 2 truy vấn');
    expect(screen).not.toHaveProperty('mentionRate');

    const empty = serviceWith({ saved: [], prompts: [], profilesReady: false, profiles: [] });
    const missing = await empty.readAiOverviewForReport('5', '2026-12');
    expect(missing.checkedQueries).toBe(0);
    expect(missing.reason).toBe('chưa kiểm');
    expect(missing.smallSample).toBe(false);
    expect(missing).not.toHaveProperty('mentionRate');
  });
});

function serviceWith(input: {
  saved: Array<Record<string, unknown>>;
  prompts: string[];
  profilesReady: boolean;
  profiles: Array<{ name: string; domain: string; approval_status: string }>;
  table?: boolean;
}): SeoAiOverviewService {
  const service = new SeoAiOverviewService(
    { databaseUrl: 'postgresql://unused' } as never,
    {
      upsertSourceStatus: async () => ({}),
      listSourceStatus: async () => [],
      listManualInputs: async () => [],
    } as never,
    { customerSites: async () => ({ name: 'X', sites: [] }) } as never,
  );
  const query = async (sql: string, values?: unknown[]) => {
      if (sql.includes('to_regclass')) {
        const name = String(values?.[0] ?? '');
        if (name.endsWith('seo_ai_overview_checks')) return { rows: [{ name: input.table === false ? null : 'seo_ai_overview_checks' }] };
        if (name.endsWith('seo_agent_geo_prompts')) return { rows: [{ name: 'seo_agent_geo_prompts' }] };
        if (name.endsWith('seo_competitor_profiles')) return { rows: [{ name: input.profilesReady ? 'seo_competitor_profiles' : null }] };
        return { rows: [{ name: null }] };
      }
      if (sql.includes('FROM seo_agent_sites')) {
        return { rows: [{ id: SITE, domain: 'example.test', brand_names: ['PTT Store'], brand_domains: ['example.test'], competitors: [] }] };
      }
      if (sql.includes('FROM seo_agent_geo_prompts')) {
        return { rows: input.prompts.map((prompt) => ({ prompt_text: prompt })) };
      }
      if (sql.includes('FROM seo_competitor_profiles')) {
        return { rows: input.profiles.filter((row) => row.approval_status === 'approved') };
      }
      if (sql.includes('FROM seo_ai_overview_checks')) return { rows: input.saved };
      if (sql.includes('INSERT INTO seo_ai_overview_checks')) {
        input.saved.push({
          query: values?.[3],
          has_ai_overview: values?.[5],
          brand_mentioned: values?.[6],
          brand_cited: values?.[7],
          competitors_mentioned: JSON.parse(String(values?.[8] ?? '[]')),
          cost_usd: values?.[14],
        });
      }
      return { rows: [] };
  };
  (service as unknown as { pool: { query: typeof query; connect: () => Promise<{ query: typeof query; release: () => void }> } }).pool = {
    query,
    connect: async () => ({ query, release() {} }),
  };
  return service;
}
