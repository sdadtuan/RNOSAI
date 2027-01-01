import { generateKeyPairSync } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { SeoGscAiController } from './seo-gsc-ai.controller';
import { parseGscAiRows, queryGscAi } from './seo-gsc-ai';
import { SeoGscAiService } from './seo-gsc-ai.service';
import { resetGscTokenCache } from './seo-gsc';
import { previousSeoReportPeriod } from './seo-report-period';

const SITE = '11111111-1111-4111-8111-111111111111';
const TEST_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function fakeAccount(): string {
  return JSON.stringify({ client_email: 'gsc@example.test', private_key: TEST_KEY });
}

describe('GĐ3-B GSC generative AI', () => {
  const previous = process.env.SEO_GSC_AI_ENABLED;

  afterEach(() => {
    resetGscTokenCache();
    if (previous === undefined) delete process.env.SEO_GSC_AI_ENABLED;
    else process.env.SEO_GSC_AI_ENABLED = previous;
  });

  it('parses site and page rows without asking for query or position', () => {
    expect(parseGscAiRows(JSON.stringify({
      rows: [{ keys: ['2026-12-01'], clicks: 4, impressions: 20, ctr: 0.2 }],
    }), false)).toEqual([{ day: '2026-12-01', page: null, clicks: 4, impressions: 20, ctr: 0.2 }]);
    expect(parseGscAiRows(JSON.stringify({
      rows: [{ keys: ['2026-12-01', 'https://example.test/a'], clicks: 1, impressions: 5, ctr: 0.2 }],
    }), true)?.[0]?.page).toBe('https://example.test/a');
  });

  it('sends scope generativeAi on both Search Analytics calls', async () => {
    const bodies: string[] = [];
    const http = async (req: { url: string; body?: string }) => {
      if (req.url.includes('oauth2')) return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
      bodies.push(String(req.body ?? ''));
      return { status: 200, headers: {}, body: JSON.stringify({ rows: [] }) };
    };
    await queryGscAi({ SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() }, http, 'sc-domain:example.test', '2026-12-01', '2026-12-31', ['date'], Date.now());
    await queryGscAi({ SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() }, http, 'sc-domain:example.test', '2026-12-01', '2026-12-31', ['date', 'page'], Date.now());
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      const parsed = JSON.parse(body) as { scope?: string; dimensions?: string[] };
      expect(parsed.scope).toBe('generativeAi');
      expect(parsed.dimensions).not.toContain('query');
    }
  });

  it('keeps the site total separate from the URL total', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    const service = serviceWith({
      table: true,
      rows: [
        { day: '2026-12-01', scope_level: 'site', page: null, clicks: 10, impressions: 100, ctr: 0.1 },
        { day: '2026-12-01', scope_level: 'page', page: 'https://example.test/a', clicks: 3, impressions: 30, ctr: 0.1 },
        { day: '2026-12-01', scope_level: 'page', page: 'https://example.test/b', clicks: 2, impressions: 20, ctr: 0.1 },
      ],
    });
    const screen = await service.readGscAiForReport('5', '2026-12');
    expect(screen.siteClicks).toBe(10);
    expect(screen.pages.reduce((sum, row) => sum + (row.clicks ?? 0), 0)).toBe(5);
    expect(screen.siteClicks).not.toBe(screen.pages.reduce((sum, row) => sum + (row.clicks ?? 0), 0));
  });

  it('uses the previous Saigon month when the period is omitted', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    const service = serviceWith({
      table: true,
      rows: [{ day: '2026-12-01', scope_level: 'site', page: null, clicks: 1, impressions: 10, ctr: 0.1 }],
    });
    const screen = await service.readGscAiForReport('5', '');
    expect(screen.period).toBe(previousSeoReportPeriod());
  });

  it('does not call GSC or write rows when the flag is off', async () => {
    delete process.env.SEO_GSC_AI_ENABLED;
    let calls = 0;
    const writes: string[] = [];
    const service = serviceWith({ table: true, rows: [], writes });
    const ran = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() },
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(ran.status).toBe('tắt cờ');
    expect(calls).toBe(0);
    expect(writes).toEqual([]);
    const screen = await service.readGscAiForReport('5', '2026-12');
    expect(screen.siteClicks).toBeNull();
    expect(screen.reason).toBe('tắt cờ');
    expect(screen.missingLabel).toBe('Chưa có dữ liệu');
  });

  it('does not call GSC when the GĐ3 table is missing', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    let calls = 0;
    const service = serviceWith({ table: false, rows: [] });
    const ran = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() },
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(ran.reason).toBe('bảng GSC AI chưa có');
    expect(calls).toBe(0);
  });

  it('replaces the period rows inside one transaction', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    const writes: string[] = [];
    const service = serviceWith({
      table: true,
      rows: [],
      writes,
    });
    const ran = await service.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() },
      http: gscHttp({ rows: [{ keys: ['2026-12-01'], clicks: 4, impressions: 20, ctr: 0.2 }] }),
    });
    expect(ran.status).toBe('ok');
    const begin = writes.indexOf('BEGIN');
    const del = writes.findIndex((sql) => sql.includes('DELETE FROM seo_gsc_ai_daily'));
    const insert = writes.findIndex((sql) => sql.includes('INSERT INTO seo_gsc_ai_daily'));
    const commit = writes.indexOf('COMMIT');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(begin);
    expect(insert).toBeGreaterThan(del);
    expect(commit).toBeGreaterThan(insert);
  });

  it('records no rows, API errors, and the 18/05/2026 floor without writing zeros', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    const writes: string[] = [];
    const empty = serviceWith({ table: true, rows: [], writes, source: [] });
    const emptyRun = await empty.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() },
      http: gscHttp({ rows: [] }),
    });
    expect(emptyRun.reason).toBe('GSC AI không trả dòng nào trong kỳ');
    expect(writes.some((sql) => sql.includes('INSERT INTO seo_gsc_ai_daily'))).toBe(false);

    const failed = serviceWith({ table: true, rows: [], writes: [] });
    const failRun = await failed.runJob({
      customerId: '5',
      period: '2026-12',
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() },
      http: gscHttp({ status: 500 }),
    });
    expect(failRun.status).toBe('lỗi nguồn');

    let calls = 0;
    const early = serviceWith({ table: true, rows: [] });
    const earlyRun = await early.runJob({
      customerId: '5',
      period: '2026-04',
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: fakeAccount() },
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '{}' }; },
    });
    expect(earlyRun.reason).toBe('GSC AI chỉ có dữ liệu từ 18/05/2026');
    expect(calls).toBe(0);
    const screen = await early.readGscAiForReport('5', '2026-04');
    expect(screen.reason).toBe('GSC AI chỉ có dữ liệu từ 18/05/2026');
    expect(screen.siteClicks).toBeNull();
  });

  it('rejects a customer outside staff scope', async () => {
    const controller = new SeoGscAiController(
      { readForCustomer: async () => ({}) } as never,
      { customerSites: async () => ({ name: 'X', sites: [{ id: SITE, domain: 'example.test', clientId: 'client-a', projectId: null }] }) } as never,
      { resolveForRequest: async () => ({ restricted: true, allowedClientIds: ['client-b'] }) } as never,
    );
    await expect(controller.screen(
      { staffUser: { staffId: '1' } } as never,
      '5',
      '2026-12',
    )).rejects.toMatchObject({ response: { error: 'client_scope_denied' } });
  });
});

function gscHttp(input: { rows?: unknown[]; status?: number }) {
  return async (req: { url: string }) => {
    if (req.url.includes('oauth2')) return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
    if (input.status && input.status >= 400) return { status: input.status, headers: {}, body: '{}' };
    return { status: 200, headers: {}, body: JSON.stringify({ rows: input.rows ?? [] }) };
  };
}

function serviceWith(input: {
  table: boolean;
  rows: Array<Record<string, unknown>>;
  writes?: string[];
  source?: Array<{ source: string; status: string; reason: string }>;
}): SeoGscAiService {
  const writes = input.writes ?? [];
  const service = new SeoGscAiService(
    { databaseUrl: 'postgresql://unused' } as never,
    {
      upsertSourceStatus: async (row: { reason: string; status: string }) => {
        writes.push(`STATUS ${row.status} ${row.reason}`);
        return row;
      },
      listSourceStatus: async () => input.source ?? [],
    } as never,
    { customerSites: async () => ({ name: 'X', sites: [] }) } as never,
  );
  const query = async (sql: string) => {
    writes.push(sql);
    if (sql.includes('to_regclass')) return { rows: [{ name: input.table ? 'seo_gsc_ai_daily' : null }] };
    if (sql.includes('FROM seo_agent_sites')) return { rows: [{ id: SITE, gsc_property: 'sc-domain:example.test' }] };
    if (sql.includes('FROM seo_gsc_ai_daily')) return { rows: input.rows };
    return { rows: [] };
  };
  (service as unknown as { pool: { query: typeof query; connect: () => Promise<{ query: typeof query; release: () => void }> } }).pool = {
    query,
    connect: async () => ({ query, release() {} }),
  };
  return service;
}
