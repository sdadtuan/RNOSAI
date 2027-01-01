import { readFileSync } from 'fs';
import { join } from 'path';
import { NotFoundException } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { SeoAgentNodeRunner } from './seo-agent-node.runner';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoAgentService } from './seo-agent.service';
import { SeoHttp } from './seo-http';
import { SeoResultsRepository } from './seo-results.repository';

const SQL_ROOT = join(__dirname, '../../../../deploy/sql');
const PRECHECK = readFileSync(join(SQL_ROOT, 'seo-agent-batch3-precheck.sql'), 'utf8');
const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const PREREQ = `
CREATE TABLE crm_customers (id BIGINT PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO crm_customers (id, name) VALUES (42, 'PTT Store'), (99, 'Other');
CREATE TABLE automation_workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID,
  name VARCHAR(255) NOT NULL,
  trigger_type VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  version INT NOT NULL DEFAULT 1,
  definition_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE automation_workflow_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES automation_workflows (id) ON DELETE CASCADE,
  node_key VARCHAR(64) NOT NULL,
  node_type VARCHAR(32) NOT NULL CHECK (node_type IN ('trigger', 'condition', 'delay', 'approval')),
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  next_node_key VARCHAR(64),
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, node_key)
);
CREATE TABLE automation_workflow_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES automation_workflows (id) ON DELETE CASCADE,
  client_id UUID,
  entity_type VARCHAR(32),
  entity_id TEXT,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'cancelled')),
  idempotency_key VARCHAR(128),
  current_node_key VARCHAR(64),
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

function statements(sql: string): string[] {
  return sql.split(/;\s*\n/).map((part) => part.trim()).filter((part) => part.replace(/--[^\n]*/g, '').trim().length > 0);
}

describe('seo-agent batch3 precheck is read-only', () => {
  it('contains only SELECT statements', () => {
    const executable = PRECHECK.replace(/--[^\n]*/g, '');
    expect(executable).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i);
    for (const part of statements(PRECHECK)) expect(part.replace(/--[^\n]*/g, '').toUpperCase()).toContain('SELECT');
  });
});

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

(pgliteReady ? describe : describe.skip)('seo results persistence', () => {
  const calls: string[] = [];

  beforeAll(() => {
    jest.spyOn(global, 'fetch').mockImplementation(() => Promise.reject(new Error('unmocked_network')));
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  async function database() {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    const query = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows, rowCount: result.rows.length };
    };
    await pg.exec(PREREQ);
    await pg.exec(readFileSync(join(SQL_ROOT, 'automation-engine-w1.sql'), 'utf8'));
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent.sql'), 'utf8'));
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch2.sql'), 'utf8'));
    // Current crawl persist writes these UAT columns. The older batch files do not add them.
    await pg.exec(`
      ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ;
      ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
      ALTER TABLE seo_agent_issues ADD COLUMN IF NOT EXISTS http_status INT;
    `);
    const executor = { query, connect: async () => ({ query, release() {} }) };
    const config = { databaseUrl: 'postgres://unused' } as AppConfigService;
    const repo = new SeoAgentRepository(config);
    const results = new SeoResultsRepository(config);
    repo.useQueryExecutor(executor as never);
    results.useQueryExecutor(executor as never);
    return { pg, query, repo, results };
  }

  it('applies batch 3 twice, rolls it back, and applies it again', async () => {
    const { pg, query } = await database();
    for (const statement of statements(PRECHECK)) await query(statement);
    const forward = readFileSync(join(SQL_ROOT, 'seo-agent-batch3.sql'), 'utf8');
    await pg.exec(forward);
    await pg.exec(forward);
    const created = await query(`SELECT to_regclass('public.seo_agent_gsc_daily')::text AS reg`);
    expect(created.rows[0].reg).toBe('seo_agent_gsc_daily');
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch3-rollback.sql'), 'utf8'));
    const gone = await query(`SELECT to_regclass('public.seo_agent_gsc_daily')::text AS reg`);
    expect(gone.rows[0].reg).toBeNull();
    const pages = await query(`SELECT to_regclass('public.seo_agent_pages')::text AS reg`);
    expect(pages.rows[0].reg).toBe('seo_agent_pages');
    const column = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_pages' AND column_name = 'is_key'`);
    expect(column.rows).toHaveLength(0);
    await pg.exec(forward);
    const back = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_pages' AND column_name = 'is_key'`);
    expect(back.rows).toHaveLength(1);
    for (const statement of statements(PRECHECK)) await query(statement);
    await pg.close();
  }, 60_000);

  it('applies batch 4 twice and rolls the item columns back', async () => {
    const { pg, query } = await database();
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch3.sql'), 'utf8'));
    const forward = readFileSync(join(SQL_ROOT, 'seo-agent-batch4.sql'), 'utf8');
    const precheck = readFileSync(join(SQL_ROOT, 'seo-agent-batch4-precheck.sql'), 'utf8');
    for (const statement of statements(precheck)) await query(statement);
    await pg.exec(forward);
    await pg.exec(forward);
    const seq = await query(`SELECT to_regclass('public.seo_agent_ref_seq')::text AS reg`);
    expect(seq.rows[0].reg).toBe('seo_agent_ref_seq');
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch4-rollback.sql'), 'utf8'));
    const gone = await query(`SELECT to_regclass('public.seo_agent_ref_seq')::text AS reg`);
    expect(gone.rows[0].reg).toBeNull();
    const items = await query(`SELECT to_regclass('public.seo_agent_items')::text AS reg`);
    expect(items.rows[0].reg).toBe('seo_agent_items');
    await pg.exec(forward);
    const kind = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_items' AND column_name = 'kind'`);
    expect(kind.rows).toHaveLength(1);
    await pg.close();
  }, 60_000);

  it('applies batch 5 twice and rolls redirect columns back', async () => {
    const { pg, query } = await database();
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch3.sql'), 'utf8'));
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch4.sql'), 'utf8'));
    const precheck = readFileSync(join(SQL_ROOT, 'seo-agent-batch5-precheck.sql'), 'utf8');
    expect(precheck.replace(/--[^\n]*/g, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i);
    for (const statement of statements(precheck)) await query(statement);
    const forward = readFileSync(join(SQL_ROOT, 'seo-agent-batch5.sql'), 'utf8');
    await pg.exec(forward);
    await pg.exec(forward);
    const column = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_pages' AND column_name = 'redirect_to'`);
    expect(column.rows).toHaveLength(1);
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch5-rollback.sql'), 'utf8'));
    const gone = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_pages' AND column_name = 'redirect_to'`);
    expect(gone.rows).toHaveLength(0);
    const pages = await query(`SELECT to_regclass('public.seo_agent_pages')::text AS reg`);
    expect(pages.rows[0].reg).toBe('seo_agent_pages');
    await pg.exec(forward);
    await pg.close();
  }, 60_000);

  it('persists crawl, GEO, schema, links, and metric rows, and hides another client', async () => {
    const { pg, query, repo, results } = await database();
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch3.sql'), 'utf8'));
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch4.sql'), 'utf8'));
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch5.sql'), 'utf8'));
    await query(
      `INSERT INTO seo_agent_sites (customer_id, client_id, domain, base_url, project_name, sitemap_url, gsc_property, brand_names, owner_authorized)
       VALUES (42, $1::uuid, 'pttstore.com', 'https://pttstore.com', 'Spa', 'https://pttstore.com/sitemap.xml', 'sc-domain:pttstore.com', ARRAY['PTT'], TRUE)`,
      [CLIENT_A],
    );
    const site = await query(`SELECT id::text FROM seo_agent_sites WHERE domain = 'pttstore.com'`);
    const siteId = String(site.rows[0].id);
    await query(
      `INSERT INTO seo_agent_sites (customer_id, client_id, domain, base_url, project_name)
       VALUES (99, $1::uuid, 'other.test', 'https://other.test', 'Other')`,
      [CLIENT_B],
    );
    const other = await query(`SELECT id::text FROM seo_agent_sites WHERE domain = 'other.test'`);
    await query(
      `INSERT INTO seo_agent_entity_profiles (site_id, legal_name, same_as, faq)
       VALUES ($1::uuid, 'PTT Store', ARRAY['https://facebook.com/ptt'], '[{"q":"Giá?","a":"Liên hệ."}]'::jsonb)`,
      [siteId],
    );
    await query(`INSERT INTO seo_agent_seed_keywords (site_id, keyword) VALUES ($1::uuid, 'spa')`, [siteId]);
    await query(
      `INSERT INTO seo_agent_rank_keywords (site_id, keyword, device) VALUES ($1::uuid, 'spa', 'desktop')`,
      [siteId],
    );
    await query(`INSERT INTO seo_agent_geo_prompts (site_id, prompt_text, priority) VALUES ($1::uuid, 'Spa nào tốt?', 1)`, [siteId]);
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('WF', 'manual', 'draft') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'running', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const executionId = String(execution.rows[0].id);
    const engine = {
      spend: async () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      listCaps: async () => [{ scope: 'global', scope_id: '', provider: 'dataforseo', daily_cap_usd: 5, monthly_cap_usd: null, active: true }],
      insertCost: async () => { throw new Error('ledger must be written in the results transaction'); },
    };
    const runner = new SeoAgentNodeRunner(repo, engine as never, results);
    const { generateKeyPairSync } = await import('crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    runner.env = {
      SEO_PAGESPEED_API_KEY: 'test-pagespeed',
      SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'gsc@example.test', private_key: pem }),
    };
    const http: SeoHttp = async (req) => {
      calls.push(req.url);
      if (req.url.includes('oauth2.googleapis.com/token')) {
        return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
      }
      if (req.url.includes('pagespeedonline')) {
        return { status: 200, headers: {}, body: JSON.stringify({ lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: { 'largest-contentful-paint': { numericValue: 1200 }, 'cumulative-layout-shift': { numericValue: 0.01 }, 'interaction-to-next-paint': { numericValue: 80 } } } }) };
      }
      if (req.url.includes('searchconsole')) {
        const body = JSON.parse(req.body || '{}') as { dimensions?: string[] };
        if (body.dimensions?.[0] === 'date') {
          return { status: 200, headers: {}, body: JSON.stringify({ rows: [{ keys: ['2026-12-10'], clicks: 4, impressions: 10, ctr: 0.4, position: 3 }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ rows: [{ keys: ['spa', 'https://pttstore.com/'], clicks: 3, impressions: 10, ctr: 0.3, position: 4 }] }) };
      }
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\n' };
      if (req.url.endsWith('/sitemap.xml')) {
        return { status: 200, headers: {}, body: '<urlset><url><loc>https://pttstore.com/</loc></url><url><loc>https://pttstore.com/orphan</loc></url></urlset>' };
      }
      if (req.url.endsWith('/orphan')) return { status: 200, headers: {}, body: '<html><head><title>Trang mo coi spa</title></head><body><h1>Spa</h1><p>spa thu gian</p></body></html>' };
      if (req.url.endsWith('/llms.txt')) return { status: 404, headers: {}, body: '' };
      return { status: 200, headers: {}, body: '<html><head><title>Trang chu spa</title></head><body><h1>Home spa</h1><p>spa thu gian</p></body></html>' };
    };
    runner.http = http;
    const request = (nodeType: string) => ({
      nodeType,
      nodeKey: 'work_1',
      config: {},
      timeoutMs: 20000,
      execution: { id: executionId, customer_id: '42', project_id: null, client_id: CLIENT_A, context_json: { site_id: siteId } },
    });

    await runner.run(request('seo_site_crawl'));
    const pages = await query(`SELECT url, is_orphan, content_hash FROM seo_agent_pages WHERE site_id = $1::uuid ORDER BY url`, [siteId]);
    expect(pages.rows).toHaveLength(2);
    expect(pages.rows.some((row) => row.url === 'https://pttstore.com/orphan' && row.is_orphan === true)).toBe(true);
    const audit = await query(`SELECT id::text, audit_type FROM seo_agent_audits WHERE site_id = $1::uuid AND audit_type = 'technical'`, [siteId]);
    expect(audit.rows).toHaveLength(1);
    const firstIssues = await query(`SELECT fingerprint, is_new FROM seo_agent_issues WHERE site_id = $1::uuid`, [siteId]);
    expect(firstIssues.rows.length).toBeGreaterThan(0);
    expect(firstIssues.rows.every((row) => typeof row.fingerprint === 'string' && row.fingerprint)).toBe(true);

    await runner.run(request('seo_site_crawl'));
    const pagesAgain = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_pages WHERE site_id = $1::uuid`, [siteId]);
    expect(pagesAgain.rows[0].n).toBe(2);
    const secondIssues = await query(
      `SELECT is_new FROM seo_agent_issues WHERE site_id = $1::uuid AND audit_id <> $2::uuid`,
      [siteId, audit.rows[0].id],
    );
    expect(secondIssues.rows.length).toBeGreaterThan(0);
    expect(secondIssues.rows.every((row) => row.is_new === false)).toBe(true);

    await runner.run(request('seo_geo_onsite'));
    const geoAudit = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_audits WHERE site_id = $1::uuid AND audit_type = 'geo_onsite'`, [siteId]);
    expect(geoAudit.rows[0].n).toBe(1);
    await runner.run(request('seo_schema_proposal'));
    const schemas = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_schema_proposals WHERE site_id = $1::uuid`, [siteId]);
    expect(Number(schemas.rows[0].n)).toBeGreaterThanOrEqual(1);
    await runner.run(request('seo_internal_links'));
    const links = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_internal_link_suggestions WHERE site_id = $1::uuid`, [siteId]);
    expect(Number(links.rows[0].n)).toBeGreaterThanOrEqual(1);

    await runner.run(request('seo_pagespeed'));
    const metrics = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_page_metrics WHERE site_id = $1::uuid`, [siteId]);
    expect(metrics.rows[0].n).toBe(1);
    await runner.run(request('seo_pagespeed'));
    const metricsAgain = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_page_metrics WHERE site_id = $1::uuid`, [siteId]);
    expect(metricsAgain.rows[0].n).toBe(1);
    const ledger = await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0)::float AS cost FROM automation_cost_ledger WHERE execution_id = $1::uuid`, [executionId]);
    expect(Number(ledger.rows[0].n)).toBeGreaterThan(0);
    expect(Number(ledger.rows[0].cost)).toBe(0);

    await runner.run(request('seo_gsc_pull'));
    const queries = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_gsc_queries WHERE site_id = $1::uuid`, [siteId]);
    expect(queries.rows[0].n).toBe(1);
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: executionId,
      payload: { kind: 'gsc', daily: [{ day: '2026-12-01', clicks: 4, impressions: 20, ctr: 0.2, position: 6 }], queries: [] },
      costs: [],
    });
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: executionId,
      payload: { kind: 'gsc', daily: [{ day: '2026-12-01', clicks: 9, impressions: 20, ctr: 0.2, position: 6 }], queries: [] },
      costs: [],
    });
    const daily = await query(`SELECT clicks FROM seo_agent_gsc_daily WHERE site_id = $1::uuid AND day = '2026-12-01'`, [siteId]);
    expect(daily.rows).toHaveLength(1);
    expect(Number(daily.rows[0].clicks)).toBe(9);

    const prompt = await query(`SELECT id::text FROM seo_agent_geo_prompts WHERE site_id = $1::uuid`, [siteId]);
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: executionId,
      payload: {
        kind: 'geo_results',
        rows: [{
          promptId: String(prompt.rows[0].id), engine: 'openai', brandMentioned: true, brandPosition: 1, ownDomainCited: false,
          citationUrls: [], citationDomains: [], citationTitles: [], competitorsMentioned: [], answerExcerpt: 'PTT',
          sentiment: null, webSearchUsed: false, error: null, estCostUsd: 0.02,
        }],
      },
      costs: [{ provider: 'openai', costUsd: 0.02 }],
    });
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: executionId,
      payload: { kind: 'ranks', rows: [{ keyword: 'spa', checkDate: '2026-12-13', rankAbsolute: 4, foundUrl: 'https://pttstore.com/', costUsd: 0.01, device: 'desktop', targetMatch: true, top10: [], serpFeatures: [] }] },
      costs: [],
    });
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: 'kw-1',
      payload: {
        kind: 'keywords',
        metrics: [{ keyword: 'spa', locationCode: 2704, languageCode: 'vi', searchVolume: 100, keywordDifficulty: 10 }],
        embeddings: [{ kind: 'keyword', refKey: 'spa', model: 'text-embedding-3-small', dims: 2, embedding: [1, 0], contentHash: 'spa' }],
        clusters: [{ clusterKey: 'spa', label: 'Spa', intent: 'commercial', mainKeyword: 'spa', keywordCount: 1, keywords: ['spa'], totalVolume: 100, targetUrl: null, action: 'create', priorityScore: 1, method: 'lexical' }],
      },
      costs: [],
    });
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: 'kw-1',
      payload: {
        kind: 'keywords',
        metrics: [{ keyword: 'spa', locationCode: 2704, languageCode: 'vi', searchVolume: 120, keywordDifficulty: 10 }],
        embeddings: [{ kind: 'keyword', refKey: 'spa', model: 'text-embedding-3-small', dims: 2, embedding: [1, 0], contentHash: 'spa' }],
        clusters: [{ clusterKey: 'spa', label: 'Spa', intent: 'commercial', mainKeyword: 'spa', keywordCount: 1, keywords: ['spa'], totalVolume: 120, targetUrl: null, action: 'create', priorityScore: 1, method: 'lexical' }],
      },
      costs: [],
    });
    const volume = await query(`SELECT search_volume, keyword_difficulty, fetched_at FROM seo_agent_keyword_metrics WHERE keyword = 'spa'`);
    expect(volume.rows).toHaveLength(1);
    expect(Number(volume.rows[0].search_volume)).toBe(120);
    await results.persist({
      siteId, executionId, customerId: '42', projectId: null, nodeKey: 'work_1', runId: 'kw-null',
      payload: {
        kind: 'keywords',
        metrics: [{ keyword: 'spa', locationCode: 2704, languageCode: 'vi', searchVolume: null, keywordDifficulty: null }],
        embeddings: [],
        clusters: [],
      },
      costs: [],
    });
    const kept = await query(`SELECT search_volume, keyword_difficulty, fetched_at FROM seo_agent_keyword_metrics WHERE keyword = 'spa'`);
    expect(Number(kept.rows[0].search_volume)).toBe(120);
    expect(Number(kept.rows[0].keyword_difficulty)).toBe(10);
    expect(String(kept.rows[0].fetched_at)).toBe(String(volume.rows[0].fetched_at));
    const clusters = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_keyword_clusters WHERE site_id = $1::uuid AND run_id = 'kw-1'`, [siteId]);
    expect(clusters.rows[0].n).toBe(1);

    const before = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_pages WHERE url = 'https://pttstore.com/rollback'`);
    await expect(results.persist({
      siteId, executionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', customerId: '42', projectId: null, nodeKey: 'work_1', runId: 'boom',
      payload: {
        kind: 'crawl', pages: [], score: 1, pagesChecked: 0, summary: {}, issues: [],
      },
      costs: [{ provider: 'pagespeed', costUsd: 1 }],
    })).rejects.toThrow();
    const after = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_pages WHERE url = 'https://pttstore.com/rollback'`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    const leaked = await query(`SELECT COUNT(*)::int AS n FROM automation_cost_ledger WHERE cost_usd = 1`);
    expect(leaked.rows[0].n).toBe(0);
    const auditsBoom = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_audits WHERE run_id = 'boom'`);
    expect(auditsBoom.rows[0].n).toBe(0);

    const loaded = await repo.loadStore(siteId);
    expect((loaded.auditCodes as string[]).length).toBeGreaterThan(0);
    expect((loaded.issues as unknown[]).length).toBeGreaterThan(0);
    expect((loaded.ranks as unknown[]).length).toBeGreaterThan(0);
    expect((loaded.geo as unknown[]).length).toBeGreaterThan(0);
    expect(loaded.customerName).toBe('PTT Store');

    const service = new SeoAgentService(repo, results);
    const scope = { restricted: true, allowedClientIds: [CLIENT_A] };
    const visible = await service.listSitePages(siteId, scope, {});
    expect((visible?.rows.length ?? 0)).toBeGreaterThan(0);
    await expect(service.listSitePages(String(other.rows[0].id), scope, {})).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.length).toBeGreaterThan(0);
    expect(jest.spyOn(global, 'fetch')).toBeDefined();
    await pg.close();
  }, 60_000);
});
