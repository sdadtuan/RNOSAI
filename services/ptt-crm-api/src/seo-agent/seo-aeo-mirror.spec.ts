import { createHash, generateKeyPairSync } from 'crypto';
import { Logger } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { runSeoAeoBackfill, formatBackfillReport } from './seo-aeo-backfill.util';
import {
  INFO_SEVERITY_TARGET,
  mapIssueSeverity,
  mapIssueStatus,
  crawlIssueFingerprints,
  issueUrlHost,
  mirrorFingerprint,
  mirrorPayloadToSeoAeo,
  MirrorSql,
  normalizeSiteHost,
} from './seo-aeo-mirror.util';
import { SeoPersist } from './seo-persist';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { SeoResultsRepository } from './seo-results.repository';

interface Call {
  text: string;
  values: unknown[];
}

type Rule = (text: string, values: unknown[]) => { rows: Array<Record<string, unknown>>; rowCount?: number } | undefined;

/** Fake Postgres client: records every statement, plays back rules, and emulates the three target tables' uniqueness. */
function fakeDb(options: { customerId?: unknown; domain?: unknown; measuredAt?: Date | null; failOn?: RegExp; failCode?: string; failRollbackTo?: boolean; rules?: Rule[] } = {}) {
  const calls: Call[] = [];
  const cwvKeys = new Set<string>();
  const gscKeys = new Set<string>();
  const issueKeys = new Set<string>();
  const counts = { cwv: 0, gsc: 0, issues: 0 };
  const customerId = 'customerId' in options ? options.customerId : '5';
  const measuredAt = 'measuredAt' in options ? options.measuredAt : new Date('2026-12-17T09:10:46.919Z');
  const client: MirrorSql & { release: () => void } = {
    release: () => undefined,
    async query(text: string, values: unknown[] = []) {
      calls.push({ text, values });
      const sql = text.replace(/\s+/g, ' ').trim();
      if (options.failRollbackTo && sql.startsWith('ROLLBACK TO SAVEPOINT')) throw new Error('connection lost');
      if (options.failOn && options.failOn.test(sql)) {
        throw Object.assign(new Error('secret row data should never be logged'), { code: options.failCode ?? '42703' });
      }
      for (const rule of options.rules ?? []) {
        const hit = rule(sql, values);
        if (hit) return hit;
      }
      if (sql.startsWith('INSERT INTO seo_agent_audits')) return { rows: [{ id: 'audit-1' }], rowCount: 1 };
      if (sql.startsWith('SELECT customer_id FROM seo_agent_sites')) {
        return { rows: customerId === undefined ? [] : [{ customer_id: customerId }] };
      }
      if (sql.startsWith('SELECT domain FROM seo_agent_sites')) {
        return { rows: options.domain === undefined ? [] : [{ domain: options.domain }] };
      }
      if (sql.startsWith('SELECT measured_at FROM seo_agent_page_metrics')) {
        return { rows: measuredAt ? [{ measured_at: measuredAt }] : [] };
      }
      if (sql.startsWith('INSERT INTO seo_aeo.seo_cwv_snapshots')) {
        const key = `${values[0]}|${values[1]}|${values[7]}|${values[8] ?? 'mobile'}`;
        if (cwvKeys.has(key)) return { rows: [], rowCount: 0 };
        cwvKeys.add(key);
        counts.cwv += 1;
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO seo_aeo.seo_gsc_daily_stats')) {
        const key = `${values[0]}|${values[1]}`;
        if (!gscKeys.has(key)) counts.gsc += 1;
        gscKeys.add(key);
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO seo_aeo.seo_technical_issues')) {
        const key = `${values[0]}|${values[8]}`;
        if (issueKeys.has(key)) return { rows: [], rowCount: 0 };
        issueKeys.add(key);
        counts.issues += 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const inserts = () => calls.filter((c) => /^\s*INSERT INTO seo_aeo\./.test(c.text));
  return { client, calls, counts, inserts };
}

const metricsPayload: SeoPersist = {
  kind: 'page_metrics',
  rows: [
    { url: 'https://pttstore.com', strategy: 'mobile', perfScore: 95, lcpMs: 1524, inpMs: null, cls: 0.0003, cruxLcp: null, cruxInp: null, cruxCls: null, cruxAvailable: false },
    { url: 'https://pttstore.com', strategy: 'desktop', perfScore: 99, lcpMs: 900, inpMs: 50, cls: 0, cruxLcp: null, cruxInp: null, cruxCls: null, cruxAvailable: false },
  ],
};

const gscPayload: SeoPersist = {
  kind: 'gsc',
  daily: [
    { day: '2026-12-13', clicks: 4, impressions: 120.4, ctr: 0.033, position: 8.25 },
    { day: '2026-12-14', clicks: 0, impressions: 0, ctr: 0, position: 0 },
  ],
  queries: [{ windowStart: '2026-12-08', windowEnd: '2026-12-14', query: 'thiet ke web', page: 'https://pttstore.com/', clicks: 2, impressions: 10, ctr: 0.2, position: 5 }],
};

const crawlPayload: SeoPersist = {
  kind: 'crawl',
  pages: [],
  score: 20,
  pagesChecked: 0,
  summary: {},
  issues: [
    { url: 'https://pttstore.com/a', category: 'technical', code: 'NOINDEX_IN_SITEMAP', severity: 'critical', message: 'Trang noindex nam trong sitemap', suggestion: 'Go noindex hoac bo khoi sitemap', source: 'rule', status: 'open' },
    { url: 'https://pttstore.com/b', category: '', code: 'MISSING_TITLE', severity: 'info', message: 'Thieu title', suggestion: null, source: 'rule', status: 'open' },
    { url: 'https://pttstore.com/c', category: 'geo', code: 'NO_SAMEAS', severity: 'high', message: 'Thieu sameAs', suggestion: null, source: 'rule', status: 'open' },
  ],
};

describe('mapping helpers', () => {
  it('maps status and severity to the values the technical page uses', () => {
    expect(mapIssueStatus('open')).toBe('detected');
    expect(mapIssueStatus('resolved')).toBe('fixed');
    expect(mapIssueStatus('dismissed')).toBe('closed');
    expect(mapIssueStatus(undefined)).toBe('detected');
    for (const s of ['critical', 'high', 'medium', 'low']) expect(mapIssueSeverity(s)).toBe(s);
    expect(INFO_SEVERITY_TARGET).toBe('low');
    expect(mapIssueSeverity('info')).toBe('low');
    expect(mapIssueSeverity('weird')).toBe('low');
  });

  it('fingerprint is per site, code and url', () => {
    const fp = mirrorFingerprint('site-1', 'CODE', 'https://x/');
    expect(fp).toBe(`agent:${createHash('md5').update('site-1|CODE|https://x/').digest('hex')}`);
    expect(mirrorFingerprint('site-2', 'CODE', 'https://x/')).not.toBe(fp);
    expect(mirrorFingerprint('site-1', 'CODE', null)).toBe(mirrorFingerprint('site-1', 'CODE', ''));
  });
});

describe('mirror a) page_metrics -> seo_cwv_snapshots', () => {
  it('writes mobile and desktop as separate devices and keeps CrUX field beside lab', async () => {
    const db = fakeDb();
    await mirrorPayloadToSeoAeo(db.client, 'site-1', metricsPayload);
    const rows = db.inserts();
    expect(rows).toHaveLength(2);
    expect(rows[0].text).toContain('seo_aeo.seo_cwv_snapshots');
    expect(rows[0].text).toContain("'pagespeed'");
    expect(rows[0].text).toContain('NOT EXISTS');
    expect(rows[0].text).toContain('COALESCE(device');
    // customer_id, url, lcp_ms, cls, inp_ms, performance_score, cwv_rating, checked_at, device, field_*
    expect(rows[0].values.slice(0, 9)).toEqual([5, 'https://pttstore.com', 1524, 0.0003, null, 95, 'incomplete', '2026-12-17T09:10:46.919Z', 'mobile']);
    expect(rows[1].values[8]).toBe('desktop');
    expect(rows[1].values[2]).toBe(900);
  });

  it('rates with cwvRating: slow LCP fails, all-null is unknown', async () => {
    const slow = fakeDb();
    await mirrorPayloadToSeoAeo(slow.client, 'site-1', { kind: 'page_metrics', rows: [{ ...(metricsPayload as { rows: Array<Record<string, unknown>> }).rows[0], lcpMs: 3100.4 } as never] });
    expect(slow.inserts()[0].values[6]).toBe('fail');
    const none = fakeDb();
    await mirrorPayloadToSeoAeo(none.client, 'site-1', { kind: 'page_metrics', rows: [{ url: 'https://pttstore.com', strategy: 'mobile', perfScore: null, lcpMs: null, inpMs: null, cls: null, cruxLcp: null, cruxInp: null, cruxCls: null, cruxAvailable: false }] });
    expect(none.inserts()[0].values[6]).toBe('unknown');
  });

  it('a desktop-only payload writes a desktop snapshot and does not replace mobile', async () => {
    const db = fakeDb();
    const payload = { kind: 'page_metrics', rows: [(metricsPayload as { rows: unknown[] }).rows[1]] } as SeoPersist;
    expect(await mirrorPayloadToSeoAeo(db.client, 'site-1', payload)).toBe(true);
    expect(db.inserts()).toHaveLength(1);
    expect(db.inserts()[0].values[8]).toBe('desktop');
  });
});

describe('mirror b) gsc daily -> seo_gsc_daily_stats', () => {
  it('upserts one total row per day with query and page empty, and never mirrors gsc queries', async () => {
    const db = fakeDb();
    await mirrorPayloadToSeoAeo(db.client, 'site-1', gscPayload);
    const rows = db.inserts();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.text).toContain('seo_aeo.seo_gsc_daily_stats');
      expect(row.text).toContain("'', ''");
      expect(row.text).toContain('ON CONFLICT (customer_id, stat_date, query, page) DO UPDATE');
    }
    // customer_id, stat_date, clicks, impressions (rounded to INT), ctr, position
    expect(rows[0].values).toEqual([5, '2026-12-13', 4, 120, 0.033, 8.25]);
    expect(rows[1].values).toEqual([5, '2026-12-14', 0, 0, 0, 0]);
    expect(db.calls.some((c) => c.values.includes('thiet ke web'))).toBe(false);
  });

  it('a gsc payload with no days writes nothing', async () => {
    const db = fakeDb();
    expect(await mirrorPayloadToSeoAeo(db.client, 'site-1', { kind: 'gsc', daily: [], queries: [] })).toBe(false);
    expect(db.calls).toHaveLength(0);
  });
});

describe('mirror c) technical issues -> seo_technical_issues', () => {
  it('copies only category technical, maps columns, and de-duplicates by fingerprint', async () => {
    const db = fakeDb();
    await mirrorPayloadToSeoAeo(db.client, 'site-1', crawlPayload);
    const rows = db.inserts();
    expect(rows).toHaveLength(2);
    expect(rows[0].text).toContain('seo_aeo.seo_technical_issues');
    expect(rows[0].text).toContain('ON CONFLICT (customer_id, fingerprint) WHERE fingerprint IS NOT NULL DO UPDATE');
    // customer_id, url, issue_type, severity, status, description, impact_notes, discovered_at, fingerprint
    expect(rows[0].values).toEqual([5, 'https://pttstore.com/a', 'NOINDEX_IN_SITEMAP', 'critical', 'detected', 'Trang noindex nam trong sitemap', 'Go noindex hoac bo khoi sitemap', null, mirrorFingerprint('site-1', 'NOINDEX_IN_SITEMAP', 'https://pttstore.com/a')]);
    // category '' counts as technical for a crawl audit, info -> low, null suggestion -> ''
    expect(rows[1].values.slice(0, 7)).toEqual([5, 'https://pttstore.com/b', 'MISSING_TITLE', 'low', 'detected', 'Thieu title', '']);
    expect(db.calls.some((c) => c.values.includes('NO_SAMEAS'))).toBe(false);
  });

  it('S5-18 / UAT-12 resolves stale crawl issues only for an exact host and still runs on a 0-issue crawl', async () => {
    expect(normalizeSiteHost('https://www.example.test/path')).toBe('example.test');
    expect(issueUrlHost('https://shop.example.test/a')).toBe('shop.example.test');
    expect(issueUrlHost('https://example.test/a')).toBe('example.test');
    expect(crawlIssueFingerprints('site-1', crawlPayload)).toContain(mirrorFingerprint('site-1', 'NO_SAMEAS', 'https://pttstore.com/c'));

    const emptyDomain = fakeDb({ domain: '' });
    await mirrorPayloadToSeoAeo(emptyDomain.client, 'site-1', crawlPayload);
    expect(emptyDomain.calls.some((c) => /UPDATE seo_aeo\.seo_technical_issues/.test(c.text))).toBe(false);

    const onpage = fakeDb({ domain: 'example.test' });
    const issues = crawlPayload.kind === 'crawl' ? crawlPayload.issues : [];
    await mirrorPayloadToSeoAeo(onpage.client, 'site-1', { kind: 'onpage', issues: [{ ...issues[0], category: 'technical' }] });
    expect(onpage.calls.some((c) => /UPDATE seo_aeo\.seo_technical_issues/.test(c.text))).toBe(false);

    const zero = fakeDb({ domain: 'example.test' });
    const zeroPayload: SeoPersist = { kind: 'crawl', pages: [], score: 100, pagesChecked: 1, summary: {}, issues: [] };
    expect(await mirrorPayloadToSeoAeo(zero.client, 'site-1', zeroPayload)).toBe(true);
    const resolve = zero.calls.find((c) => /UPDATE seo_aeo\.seo_technical_issues/.test(c.text));
    expect(resolve).toBeTruthy();
    expect(resolve?.text).not.toMatch(/ILIKE/);
    expect(resolve?.text).toMatch(/=\s*\$3/);
    expect(resolve?.values[2]).toBe('example.test');
    expect(resolve?.text).not.toMatch(/category\s*=\s*'technical'/);

    const recrawl = fakeDb({ domain: 'https://www.example.test' });
    await mirrorPayloadToSeoAeo(recrawl.client, 'site-1', crawlPayload);
    const recrawlResolve = recrawl.calls.find((c) => /UPDATE seo_aeo\.seo_technical_issues/.test(c.text));
    expect(recrawlResolve?.values[1]).toEqual(expect.arrayContaining([
      mirrorFingerprint('site-1', 'NOINDEX_IN_SITEMAP', 'https://pttstore.com/a'),
      mirrorFingerprint('site-1', 'NO_SAMEAS', 'https://pttstore.com/c'),
    ]));
    expect(recrawlResolve?.values[2]).toBe('example.test');
  });

  it('geo_onsite and onpage issues are not mirrored unless they say technical', async () => {
    const issues = crawlPayload.kind === 'crawl' ? crawlPayload.issues : [];
    const geo = fakeDb();
    expect(await mirrorPayloadToSeoAeo(geo.client, 'site-1', { kind: 'geo_onsite', score: 0, pagesChecked: 1, summary: {}, issues: [issues[2]] })).toBe(false);
    expect(geo.calls).toHaveLength(0);
    const onpage = fakeDb();
    await mirrorPayloadToSeoAeo(onpage.client, 'site-1', { kind: 'onpage', issues: [{ ...issues[0], category: 'onpage' }, { ...issues[0], code: 'EXPLICIT', category: 'technical' }] });
    expect(onpage.inserts()).toHaveLength(1);
    expect(onpage.inserts()[0].values[2]).toBe('EXPLICIT');
  });
});

describe('mirror guards', () => {
  it.each([[null], [undefined], [''], ['abc'], ['0']])('customer_id %p -> nothing is written, savepoint is released', async (customerId) => {
    const db = fakeDb({ customerId });
    expect(await mirrorPayloadToSeoAeo(db.client, 'site-1', gscPayload)).toBe(false);
    expect(db.inserts()).toHaveLength(0);
    const statements = db.calls.map((c) => c.text.replace(/\s+/g, ' ').trim().split(' ')[0]);
    expect(statements).toEqual(['SAVEPOINT', 'SELECT', 'RELEASE']);
  });

  it('payload kinds with nothing to mirror run no SQL at all', async () => {
    const db = fakeDb();
    expect(await mirrorPayloadToSeoAeo(db.client, 'site-1', { kind: 'links', suggestions: [] })).toBe(false);
    expect(db.calls).toHaveLength(0);
  });

  it('is idempotent: a second run adds no cwv rows, no issues and no new gsc days', async () => {
    const db = fakeDb();
    for (const payload of [metricsPayload, gscPayload, crawlPayload]) await mirrorPayloadToSeoAeo(db.client, 'site-1', payload);
    const first = { ...db.counts };
    expect(first).toEqual({ cwv: 2, gsc: 2, issues: 2 });
    for (const payload of [metricsPayload, gscPayload, crawlPayload]) await mirrorPayloadToSeoAeo(db.client, 'site-1', payload);
    expect(db.counts).toEqual(first);
  });
});

describe('mirror failure never breaks the main persist', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  function repoWith(db: ReturnType<typeof fakeDb>): SeoResultsRepository {
    const repo = new SeoResultsRepository({} as AppConfigService);
    repo.useQueryExecutor({ query: db.client.query.bind(db.client), connect: async () => db.client } as never);
    return repo;
  }
  const input = (payload: SeoPersist) => ({ siteId: 'site-1', executionId: null, customerId: null, projectId: null, nodeKey: 'work_1', runId: 'r1', payload, costs: [] });
  const verbs = (db: ReturnType<typeof fakeDb>) => db.calls.map((c) => c.text.replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' '));

  it('mirror error -> ROLLBACK TO SAVEPOINT, warn with kind and pg code only, main write still COMMITs', async () => {
    const db = fakeDb({ failOn: /^INSERT INTO seo_aeo\.seo_gsc_daily_stats/, failCode: '42P01' });
    await repoWith(db).persist(input(gscPayload));
    const v = verbs(db);
    expect(v).toContain('ROLLBACK TO SAVEPOINT');
    expect(v).toContain('COMMIT');
    expect(v).not.toContain('ROLLBACK');
    // the agent's own rows were written before the mirror
    expect(db.calls.some((c) => c.text.includes('INSERT INTO seo_agent_gsc_daily'))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('kind=gsc');
    expect(message).toContain('pg_code=42P01');
    expect(message).not.toContain('secret row data');
    expect(message).not.toContain('2026-12');
  });

  it('a missing fingerprint column (42703) only skips the issue mirror', async () => {
    const db = fakeDb({ failOn: /^INSERT INTO seo_aeo\.seo_technical_issues/ });
    await repoWith(db).persist(input(crawlPayload));
    expect(verbs(db)).toContain('COMMIT');
    expect(db.calls.some((c) => c.text.includes('INSERT INTO seo_agent_issues'))).toBe(true);
    expect(String(warn.mock.calls[0][0])).toContain('pg_code=42703');
  });

  it('customer_id null on the site -> agent rows written, mirror writes nothing', async () => {
    const db = fakeDb({ customerId: null });
    await repoWith(db).persist(input(metricsPayload));
    expect(db.calls.some((c) => c.text.includes('seo_agent_page_metrics'))).toBe(true);
    expect(db.inserts()).toHaveLength(0);
    expect(verbs(db)).toContain('COMMIT');
    expect(warn).not.toHaveBeenCalled();
  });

  it('happy path: agent write, mirror write, then COMMIT in one transaction', async () => {
    const db = fakeDb();
    await repoWith(db).persist(input(metricsPayload));
    const v = verbs(db);
    expect(v[0]).toBe('BEGIN');
    expect(v[v.length - 1]).toBe('COMMIT');
    const agentAt = db.calls.findIndex((c) => c.text.includes('INSERT INTO seo_agent_page_metrics'));
    const mirrorAt = db.calls.findIndex((c) => c.text.includes('INSERT INTO seo_aeo.seo_cwv_snapshots'));
    expect(agentAt).toBeGreaterThan(0);
    expect(mirrorAt).toBeGreaterThan(agentAt);
    expect(warn).not.toHaveBeenCalled();
  });

  it('if the savepoint rollback itself fails the connection is broken: persist rejects and rolls back', async () => {
    const db = fakeDb({ failOn: /^INSERT INTO seo_aeo\.seo_gsc_daily_stats/, failRollbackTo: true });
    await expect(repoWith(db).persist(input(gscPayload))).rejects.toThrow('connection lost');
    expect(verbs(db)).toContain('ROLLBACK');
    expect(verbs(db)).not.toContain('COMMIT');
  });

  it('an error in the agent write itself still rolls everything back', async () => {
    const db = fakeDb({ failOn: /^INSERT INTO seo_agent_gsc_daily/, failCode: '22003' });
    await expect(repoWith(db).persist(input(gscPayload))).rejects.toMatchObject({ code: '22003' });
    expect(verbs(db)).toContain('ROLLBACK');
    expect(db.inserts()).toHaveLength(0);
  });
});

describe('runGsc sends dataState all on the daily request only', () => {
  const site: SeoSiteContext = {
    id: 'site-1', domain: 'example.test', baseUrl: 'https://example.test', sitemapUrl: 'https://example.test/sitemap.xml',
    gscProperty: 'sc-domain:example.test', industry: 'spa', brandNames: ['Example'], brandDomains: ['example.test'],
    competitors: [], ownerAuthorized: true, maxUrls: 20, name: 'Example',
  };
  const store: SeoWorkStore = {
    pages: [], prompts: [], seeds: [], entity: null, auditCodes: [], issues: [], ranks: [], geo: [], proposalsPending: 0,
    customerName: 'Example', knownPages: [],
  } as unknown as SeoWorkStore;

  it('daily body has dataState all; the query request is unchanged', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const bodies: Array<Record<string, unknown>> = [];
    const result = await executeSeoNode({
      nodeType: 'seo_gsc_pull',
      config: {},
      site,
      store,
      env: { SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'gsc@example.test', private_key: pem }) },
      budget: async () => ({ allow: true, warn: false }),
      now: new Date('2026-12-17T03:00:00.000Z'),
      http: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
        bodies.push(JSON.parse(req.body || '{}') as Record<string, unknown>);
        return { status: 200, headers: {}, body: JSON.stringify({ rows: [] }) };
      },
    });
    expect(result.status).toBe('ok');
    const daily = bodies.find((b) => (b.dimensions as string[])[0] === 'date');
    const queries = bodies.find((b) => (b.dimensions as string[])[0] === 'query');
    expect(daily).toMatchObject({ startDate: '2026-11-10', endDate: '2026-12-14', dimensions: ['date'], rowLimit: 25000, dataState: 'all' });
    expect(queries).toBeDefined();
    expect(queries).not.toHaveProperty('dataState');
  });
});

describe('backfill', () => {
  function backfillDb(options: { fingerprintColumn?: boolean } = {}) {
    const column = options.fingerprintColumn ?? true;
    const written = { cwv: new Set<string>(), gsc: new Set<string>(), issues: new Set<string>() };
    const calls: string[] = [];
    const client: MirrorSql = {
      async query(text: string, values: unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        calls.push(sql);
        if (sql.includes('information_schema.columns')) return { rows: column ? [{ '?column?': 1 }] : [] };
        if (sql.includes('FROM seo_agent_page_metrics m')) {
          return { rows: [{ customer_id: '5', url: 'https://pttstore.com', perf_score: '95.0', lcp_ms: 1524, inp_ms: null, cls: '0.0003', measured_at: new Date('2026-12-17T09:10:46.919Z') }] };
        }
        if (sql.includes('FROM seo_agent_gsc_daily d')) {
          return { rows: [{ customer_id: '5', day: '2026-12-14', clicks: 0, impressions: 0, ctr: '0.00000', position: '0.00' }] };
        }
        if (sql.includes('FROM seo_agent_issues i')) {
          return { rows: [
            { customer_id: '5', site_id: 'site-1', url: 'https://pttstore.com/', code: 'NOINDEX_IN_SITEMAP', severity: 'critical', message: 'm1', suggestion: 's1', status: 'open', created_at: new Date('2026-12-16T09:08:39Z') },
            { customer_id: '5', site_id: 'site-1', url: 'https://pttstore.com/x', code: 'MISSING_TITLE', severity: 'low', message: 'm2', suggestion: null, status: 'open', created_at: new Date('2026-12-16T09:08:39Z') },
          ] };
        }
        if (sql.startsWith('SELECT 1 FROM seo_aeo.seo_cwv_snapshots')) return { rows: written.cwv.has(`${values[0]}|${values[1]}|${values[2]}`) ? [{}] : [] };
        if (sql.startsWith('SELECT 1 FROM seo_aeo.seo_gsc_daily_stats')) return { rows: written.gsc.has(`${values[0]}|${values[1]}`) ? [{}] : [] };
        if (sql.startsWith('SELECT 1 FROM seo_aeo.seo_technical_issues')) return { rows: written.issues.has(`${values[0]}|${values[1]}`) ? [{}] : [] };
        if (sql.startsWith('INSERT INTO seo_aeo.seo_cwv_snapshots')) {
          const key = `${values[0]}|${values[1]}|${values[7]}`;
          if (written.cwv.has(key)) return { rows: [], rowCount: 0 };
          written.cwv.add(key);
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO seo_aeo.seo_gsc_daily_stats')) {
          written.gsc.add(`${values[0]}|${values[1]}`);
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO seo_aeo.seo_technical_issues')) {
          const key = `${values[0]}|${values[8]}`;
          if (written.issues.has(key)) return { rows: [], rowCount: 0 };
          written.issues.add(key);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [] };
      },
    };
    return { client, calls, written };
  }

  it('dry run only runs SELECT and reports what an apply would write', async () => {
    const db = backfillDb();
    const report = await runSeoAeoBackfill(db.client, { apply: false });
    expect(db.calls.every((sql) => sql.startsWith('SELECT'))).toBe(true);
    expect(report.cwv).toEqual({ candidates: 1, wouldInsert: 1, wouldUpdate: 0, written: 0 });
    expect(report.gsc).toEqual({ candidates: 1, wouldInsert: 1, wouldUpdate: 0, written: 0 });
    expect(report.technicalIssues).toEqual({ candidates: 2, wouldInsert: 2, wouldUpdate: 0, written: 0 });
    expect(formatBackfillReport(report)).toContain('DRY-RUN (no writes)');
    expect(formatBackfillReport(report)).not.toContain('pttstore');
  });

  it('apply writes with the live mapping, and a second apply writes nothing new', async () => {
    const db = backfillDb();
    const first = await runSeoAeoBackfill(db.client, { apply: true });
    expect(first.cwv.written).toBe(1);
    expect(first.gsc.written).toBe(1);
    expect(first.technicalIssues.written).toBe(2);
    const second = await runSeoAeoBackfill(db.client, { apply: true });
    expect(second.cwv).toMatchObject({ wouldInsert: 0, written: 0 });
    expect(second.technicalIssues).toMatchObject({ wouldInsert: 0, written: 0 });
    expect(second.gsc).toMatchObject({ wouldInsert: 0, wouldUpdate: 1 });
    expect(db.written.cwv.size).toBe(1);
    expect(db.written.issues.size).toBe(2);
  });

  it('apply refuses to run before the migration, dry run still reports', async () => {
    const db = backfillDb({ fingerprintColumn: false });
    await expect(runSeoAeoBackfill(db.client, { apply: true })).rejects.toThrow('seo_aeo_agent_mirror.sql');
    const report = await runSeoAeoBackfill(backfillDb({ fingerprintColumn: false }).client, { apply: false });
    expect(report.fingerprintColumn).toBe(false);
    expect(report.technicalIssues.wouldInsert).toBe(2);
  });
});
