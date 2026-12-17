import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoMonthlyReportService } from './seo-monthly-report.service';
import { SeoReportNarrativeService } from './seo-report-narrative.service';
import { parseMonth } from './seo-monthly-report.util';

/**
 * Runs the real SQL against a throw-away Postgres that already has the deploy/sql files applied.
 * Skipped unless SEO_REPORT_TEST_DATABASE_URL is set. Never point it at a shared or production database:
 * the suite inserts and deletes rows for customers 5 and 6.
 */
const url = process.env.SEO_REPORT_TEST_DATABASE_URL;
const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OPEN = { restricted: false, allowedClientIds: [] };

(url ? describe : describe.skip)('monthly report SQL on a real Postgres', () => {
  let pool: Pool;
  let site = '';
  const config = { databaseUrl: url } as AppConfigService;
  let repo: SeoMonthlyReportRepository;
  let agent: SeoAgentRepository;
  let link: SeoLinkRepository;

  const q = (text: string, values?: unknown[]) => pool.query(text, values);

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 4 });
    await q(`DELETE FROM seo_aeo.seo_cwv_snapshots WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM seo_aeo.seo_gsc_daily_stats WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM seo_aeo.seo_technical_issues WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM seo_agent_items WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM seo_agent_sites WHERE customer_id IN (5, 6)`);
    await q(`DELETE FROM automation_cost_ledger WHERE node_key = 'seo_monthly_report_narrative'`);
    const created = await q(
      `INSERT INTO seo_agent_sites (customer_id, client_id, domain, base_url) VALUES (5, $1::uuid, 'example.vn', 'https://example.vn/') RETURNING id::text`,
      [CLIENT],
    );
    site = String(created.rows[0].id);
    // CWV: two Nov measurements of one url (newest wins), one at 31 Oct 18:00 UTC (= 1 Nov ICT, in), one at 30 Nov 20:00 UTC (= 1 Dec ICT, out), one in Oct.
    await q(
      `INSERT INTO seo_aeo.seo_cwv_snapshots (customer_id, url, lcp_ms, cls, inp_ms, performance_score, cwv_rating, checked_at) VALUES
       (5, 'https://example.vn/', 3000, 0.2, 300, 50, 'fail', '2026-11-05T03:00:00Z'),
       (5, 'https://example.vn/', 2000, 0.05, 150, 90, 'pass', '2026-11-20T03:00:00Z'),
       (5, 'https://example.vn/a', 2200, 0.05, 150, 70, 'pass', '2026-10-31T18:00:00Z'),
       (5, 'https://example.vn/out', 2200, 0.05, 150, 70, 'pass', '2026-11-30T20:00:00Z'),
       (5, 'https://example.vn/', 2600, 0.05, 150, 60, 'fail', '2026-10-10T03:00:00Z')`,
    );
    await q(
      `INSERT INTO seo_aeo.seo_gsc_daily_stats (customer_id, stat_date, query, page, clicks, impressions, ctr, position) VALUES
       (5, '2026-11-01', '', '', 10, 100, 0.1, 5), (5, '2026-11-02', '', '', 20, 400, 0.05, 10),
       (5, '2026-11-02', 'per query', '', 999, 999, 0.5, 1), (5, '2026-12-01', '', '', 77, 77, 0.5, 1),
       (5, '2026-10-31', '', '', 8, 80, 0.1, 6)`,
    );
    await q(
      `INSERT INTO seo_agent_gsc_queries (site_id, window_start, window_end, query, page, clicks, impressions, position) VALUES
       ($1::uuid, '2026-11-01', '2026-11-07', 'giay', 'https://example.vn/', 10, 100, 4),
       ($1::uuid, '2026-11-02', '2026-11-08', 'giay', 'https://example.vn/', 10, 100, 4),
       ($1::uuid, '2026-11-08', '2026-11-14', 'giay', 'https://example.vn/', 20, 300, 8),
       ($1::uuid, '2026-10-28', '2026-11-03', 'giay', 'https://example.vn/', 500, 500, 1),
       ($1::uuid, '2026-10-01', '2026-10-07', 'giay', 'https://example.vn/', 5, 50, 4)`,
      [site],
    );
    await q(
      `INSERT INTO seo_aeo.seo_technical_issues (customer_id, url, issue_type, severity, status, discovered_at, resolved_at) VALUES
       (5, 'https://example.vn/', 'MISSING_TITLE', 'high', 'detected', '2026-11-03T03:00:00Z', NULL),
       (5, 'https://example.vn/a', 'SLOW', 'medium', 'fixed', '2026-11-04T03:00:00Z', '2026-11-20T03:00:00Z'),
       (5, 'https://example.vn/b', 'OLD', 'low', 'closed', '2026-09-01T03:00:00Z', '2026-09-05T03:00:00Z'),
       (5, 'https://example.vn/c', 'LATER', 'low', 'detected', '2026-12-02T03:00:00Z', NULL)`,
    );
    const audit = await q(
      `INSERT INTO seo_agent_audits (site_id, audit_type, pages_checked, score, started_at) VALUES
       ($1::uuid, 'technical', 50, 80.5, '2026-11-15T03:00:00Z'), ($1::uuid, 'technical', 50, 10, '2026-12-15T03:00:00Z'),
       ($1::uuid, 'geo_onsite', 10, NULL, '2026-11-16T03:00:00Z') RETURNING id::text`,
      [site],
    );
    await q(
      `INSERT INTO seo_agent_issues (audit_id, site_id, url, category, code, severity, message, status, created_at) VALUES
       ($2::uuid, $1::uuid, 'https://example.vn/', 'geo', 'NO_FAQ', 'medium', 'm', 'open', '2026-11-16T03:00:00Z'),
       ($2::uuid, $1::uuid, 'https://example.vn/', 'technical', 'T1', 'medium', 'm', 'open', '2026-11-16T03:00:00Z')`,
      [site, audit.rows[0].id],
    );
    const prompt = await q(`INSERT INTO seo_agent_geo_prompts (site_id, prompt_text) VALUES ($1::uuid, 'giày tốt nhất') RETURNING id::text`, [site]);
    await q(
      `INSERT INTO seo_agent_geo_results (site_id, prompt_id, run_id, engine, brand_mentioned, brand_position, competitors_mentioned, citation_domains, ran_at, error) VALUES
       ($1::uuid, $2::uuid, 'r1', 'openai', TRUE, 2, ARRAY['Nike'], ARRAY['example.vn'], '2026-11-12T03:00:00Z', NULL),
       ($1::uuid, $2::uuid, 'r1', 'gemini', FALSE, NULL, ARRAY[]::text[], ARRAY[]::text[], '2026-11-12T03:00:00Z', NULL),
       ($1::uuid, $2::uuid, 'r1', 'perplexity', TRUE, 1, ARRAY[]::text[], ARRAY[]::text[], '2026-11-12T03:00:00Z', '[API_ERROR] http_500')`,
      [site, prompt.rows[0].id],
    );
    const proposal = await q(
      `INSERT INTO seo_agent_items (customer_id, client_id, site_id, proposal_type, workflow_code, severity, title, expires_at, kind, status, external_ref, decided_by, decided_at, created_at)
       VALUES (5, $2::uuid, $1::uuid, 'schema', 'WF06', 'medium', 'Thêm schema FAQ', NOW() + INTERVAL '1 day', 'proposal', 'approved', 'SEO-1', 'ceo@x.vn', '2026-11-09T03:00:00Z', '2026-11-08T03:00:00Z') RETURNING id::text`,
      [site, CLIENT],
    );
    await q(`INSERT INTO seo_agent_item_events (item_id, action, actor, created_at) VALUES ($1::uuid, 'approved', 'ceo@x.vn', '2026-11-09T03:00:00Z')`, [proposal.rows[0].id]);
    await q(
      `INSERT INTO seo_agent_items (customer_id, client_id, site_id, proposal_type, severity, title, expires_at, kind, status, created_at)
       VALUES (5, $2::uuid, $1::uuid, 'alert', 'high', 'alert', NOW(), 'alert', 'open', '2026-11-08T03:00:00Z')`,
      [site, CLIENT],
    );
    repo = new SeoMonthlyReportRepository(config);
    agent = new SeoAgentRepository(config);
    link = new SeoLinkRepository(config);
  });

  afterAll(async () => {
    await repo.onModuleDestroy();
    await agent.onModuleDestroy();
    await (link as unknown as { onModuleDestroy?: () => Promise<void> }).onModuleDestroy?.();
    await pool.end();
  });

  it('reads one month in ICT and ignores everything outside it', async () => {
    const data = await repo.loadMonth('5', [site], parseMonth('2026-11')!);
    expect(data.cwv.map((r) => [r.url, r.performance]).sort()).toEqual([['https://example.vn/', 90], ['https://example.vn/a', 70]]);
    expect(data.gscDaily.map((d) => [d.day, d.clicks])).toEqual([['2026-11-01', 10], ['2026-11-02', 20]]);
    expect(data.gscWindows).toEqual([{ start: '2026-11-01', end: '2026-11-07' }, { start: '2026-11-08', end: '2026-11-14' }]);
    expect(data.gscQueries).toEqual([{ key: 'giay', clicks: 30, impressions: 400, position: 7 }]);
    expect(data.gscPages[0]).toMatchObject({ key: 'https://example.vn/', clicks: 30 });
    expect(data.issues.map((i) => [i.group, i.code, i.status]).sort()).toEqual([
      ['geo', 'NO_FAQ', 'Phát hiện'], ['technical', 'MISSING_TITLE', 'Phát hiện'], ['technical', 'SLOW', 'Đã sửa'],
    ]);
    expect(data.technicalAudit).toEqual({ score: 80.5, pagesChecked: 50, date: '2026-11-15' });
    expect(data.geoAudit).toMatchObject({ score: null, pagesChecked: 10 });
    expect(data.geo.map((g) => [g.engine, g.brandMentioned]).sort()).toEqual([['ChatGPT', true], ['Gemini', false]]);
    expect(data.proposals).toMatchObject([{ refCode: 'SEO-1', status: 'Đã duyệt', approvedBy: 'ceo@x.vn' }]);
    expect(data.approvals).toMatchObject([{ action: 'Đã duyệt', title: 'Thêm schema FAQ', approvedBy: 'ceo@x.vn' }]);
    const october = await repo.loadMonth('5', [site], parseMonth('2026-10')!);
    expect(october.gscDaily.map((d) => d.day)).toEqual(['2026-10-31']);
    expect(october.gscWindows).toEqual([{ start: '2026-10-01', end: '2026-10-07' }]);
    const other = await repo.loadMonth('6', [], parseMonth('2026-11')!);
    expect(other.cwv).toEqual([]);
    expect(other.gscQueries).toEqual([]);
  });

  it('two simultaneous drafts end with exactly one pending item and a normal ref', async () => {
    const make = () => repo.insertDraft({ customerId: '5', clientId: CLIENT, month: '2026-11', title: 't', summary: null, payload: { snapshot_hash: 'h' }, evidence: {}, expiresAt: new Date(Date.now() + 3600_000), actor: 'a' });
    const results = await Promise.all([make(), make(), make()]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    const rows = await q(`SELECT external_ref, status, kind, proposal_type FROM seo_agent_items WHERE proposal_type = 'report_narrative' AND customer_id = 5`);
    expect(rows.rows).toEqual([{ external_ref: 'report_narrative:5:2026-11:v1', status: 'pending', kind: 'proposal', proposal_type: 'report_narrative' }]);
  });

  it('is approved through the normal decision path, then a new version may be drafted', async () => {
    const [pending] = (await repo.listNarratives('5', '2026-11')).filter((n) => n.status === 'pending');
    const decided = await link.decideLinked({ itemId: pending.id, decision: 'approved', note: null, actor: 'ceo@x.vn' });
    expect(decided).toMatchObject({ status: 'approved', resumed: false });
    expect(await repo.updateDraft(pending.id, { sections: {} as never, unverifiedNumbers: [], snapshotHash: 'x', summary: null, actor: 'a', actorUserId: null })).toBe(false);
    const again = await repo.insertDraft({ customerId: '5', clientId: CLIENT, month: '2026-11', title: 't', summary: null, payload: {}, evidence: {}, expiresAt: new Date(Date.now() + 3600_000), actor: 'a' });
    expect(again).toMatchObject({ created: true, version: 2 });
    const list = await repo.listNarratives('5', '2026-11');
    expect(list.map((n) => [n.version, n.status])).toEqual([[2, 'pending'], [1, 'approved']]);
  });

  it('narrative generation without a budget cap writes nothing and makes no HTTP call', async () => {
    await q(`DELETE FROM seo_agent_items WHERE proposal_type = 'report_narrative' AND customer_id = 5`);
    await q(`DELETE FROM automation_budget_caps WHERE provider IN ('openai', 'all')`).catch(() => undefined);
    const narrative = new SeoReportNarrativeService(repo, agent, link);
    const http = jest.fn();
    narrative.http = http as never;
    narrative.env = { SEO_OPENAI_API_KEY: 'sk-test-key-not-real' };
    const service = new SeoMonthlyReportService(repo, narrative, agent);
    const result = await service.generateNarrative('5', '2026-11', OPEN, 'staff@x.vn');
    expect(result).toMatchObject({ status: 'waiting_budget', reason: 'unconfigured' });
    expect(http).not.toHaveBeenCalled();
    const ledger = await q(`SELECT count(*)::int AS n FROM automation_cost_ledger WHERE node_key = 'seo_monthly_report_narrative'`);
    expect(ledger.rows[0].n).toBe(0);
    const caps = await q(`SELECT count(*)::int AS n FROM automation_budget_caps`);
    expect(caps.rows[0].n).toBe(0);
    const items = await q(`SELECT count(*)::int AS n FROM seo_agent_items WHERE proposal_type = 'report_narrative'`);
    expect(items.rows[0].n).toBe(0);
  });

  it('with caps in the database the same call creates a draft, books the cost and the status endpoint sees it', async () => {
    await q(`INSERT INTO automation_budget_caps (scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active) VALUES ('global', '', 'openai', 5, 50, TRUE), ('customer', '5', 'openai', 5, 50, TRUE)`);
    try {
      const narrative = new SeoReportNarrativeService(repo, agent, link);
      const http = jest.fn(async () => ({ status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary_lines: ['Lượt nhấp tháng này có 30 lượt.'], pdf: { done: [], next: [], conclusions: {} } }) } }], usage: { prompt_tokens: 800, completion_tokens: 300 } }) }));
      narrative.http = http as never;
      narrative.env = { SEO_OPENAI_API_KEY: 'sk-test-key-not-real' };
      const service = new SeoMonthlyReportService(repo, narrative, agent);
      const result = await service.generateNarrative('5', '2026-11', OPEN, 'staff@x.vn');
      expect(result).toMatchObject({ status: 'created', version: 1 });
      expect(http).toHaveBeenCalledTimes(1);
      const ledger = await q(`SELECT state, cost_usd::float AS c, execution_id FROM automation_cost_ledger WHERE node_key = 'seo_monthly_report_narrative'`);
      expect(ledger.rows).toHaveLength(1);
      expect(ledger.rows[0]).toMatchObject({ state: 'final', execution_id: null });
      expect(ledger.rows[0].c).toBeGreaterThan(0);
      const status = await service.status('5', '2026-11', OPEN);
      expect(status.narrative).toMatchObject({ state: 'pending', version: 1, valid_for_current_data: false });
      expect(await service.generateNarrative('5', '2026-11', OPEN, 'staff@x.vn')).toMatchObject({ status: 'pending_exists', version: 1 });
      expect(http).toHaveBeenCalledTimes(1);
    } finally {
      await q(`DELETE FROM automation_budget_caps WHERE provider = 'openai'`);
      await q(`DELETE FROM automation_cost_ledger WHERE node_key = 'seo_monthly_report_narrative'`);
    }
  });
});
