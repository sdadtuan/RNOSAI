import { AppConfigService } from '../config/app-config.service';
import { SeoAgentRepository } from './seo-agent.repository';

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
const KEY_A = '33333333-3333-4333-8333-333333333333';
const KEY_B = '44444444-4444-4444-8444-444444444444';

(pgliteReady ? describe : describe.skip)('SEO export and weekly report facts', () => {
  let repo: SeoAgentRepository;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(`
      CREATE TABLE seo_agent_sites (
        id UUID PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        project_name TEXT NOT NULL DEFAULT '',
        domain TEXT NOT NULL,
        seo_project_id BIGINT
      );
      INSERT INTO seo_agent_sites (id, customer_id, project_name, domain, seo_project_id) VALUES
        ('${SITE_A}', 42, 'PTT Ads', 'pttads.vn', 7),
        ('${SITE_B}', 99, 'Khác', 'other.test', 7);
      CREATE TABLE seo_agent_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        site_id UUID,
        proposal_type TEXT NOT NULL,
        workflow_code TEXT,
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        payload_json JSONB NOT NULL DEFAULT '{}',
        evidence_json JSONB NOT NULL DEFAULT '{}',
        approval_id UUID,
        expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        decided_by TEXT,
        decided_at TIMESTAMPTZ,
        decision_note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        kind TEXT NOT NULL DEFAULT 'proposal'
      );
      INSERT INTO seo_agent_items (customer_id, site_id, proposal_type, title, status, created_at, decided_at) VALUES
        (42, '${SITE_A}', 'schema_jsonld', 'keep', 'pending', '2026-12-08T02:00:00Z', NULL),
        (42, '${SITE_A}', 'schema_jsonld', 'approved-one', 'approved', '2026-12-09T02:00:00Z', '2026-12-09T03:00:00Z'),
        (42, '${SITE_A}', 'schema_jsonld', 'approved-earlier', 'approved', '2026-12-01T02:00:00Z', '2026-12-10T03:00:00Z'),
        (42, '${SITE_A}', 'schema_jsonld', 'approved-after', 'approved', '2026-12-08T02:00:00Z', '2026-12-14T03:00:00Z'),
        (42, '${SITE_A}', 'schema_jsonld', 'rejected-one', 'rejected', '2026-12-09T02:00:00Z', NULL),
        (42, '${SITE_A}', 'schema_jsonld', 'expired-one', 'expired', '2026-12-09T02:00:00Z', NULL),
        (42, '${SITE_A}', 'schema_jsonld', 'outside', 'pending', '2026-12-01T02:00:00Z', NULL),
        (99, '${SITE_B}', 'schema_jsonld', 'other-customer', 'pending', '2026-12-08T02:00:00Z', NULL),
        (42, '${SITE_A}', 'alert', 'canh bao', 'pending', '2026-12-10T02:00:00Z', NULL);
      CREATE TABLE seo_agent_rank_keywords (
        id UUID PRIMARY KEY,
        site_id UUID NOT NULL,
        keyword TEXT NOT NULL
      );
      INSERT INTO seo_agent_rank_keywords (id, site_id, keyword) VALUES
        ('${KEY_A}', '${SITE_A}', 'ptt ads'),
        ('${KEY_B}', '${SITE_B}', 'other');
      CREATE TABLE seo_agent_rank_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        site_id UUID NOT NULL,
        tracked_id UUID NOT NULL,
        keyword TEXT NOT NULL,
        check_date DATE NOT NULL,
        rank_absolute INT
      );
      INSERT INTO seo_agent_rank_history (site_id, tracked_id, keyword, check_date, rank_absolute) VALUES
        ('${SITE_A}', '${KEY_A}', 'ptt ads', '2026-12-08', 4),
        ('${SITE_A}', '${KEY_A}', 'ptt ads', '2026-12-14', 1),
        ('${SITE_B}', '${KEY_B}', 'other', '2026-12-08', 30);
    `);
    const run = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    repo = new SeoAgentRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor({ query: run } as never);
  }, 60_000);

  it('lists export rows only inside the customer, project, status, and date window', async () => {
    const rows = await repo.listItemsForExport(null, {
      customerId: '42',
      siteId: null,
      seoProjectIds: ['7'],
      statuses: ['pending'],
      types: ['proposals'],
      from: '2026-12-07',
      to: '2026-12-13',
    });
    expect(rows.map((row) => row.title)).toEqual(['keep']);
  });

  it('counts pending proposals and averages rank only for that customer inside an exclusive end', async () => {
    const facts = await repo.reportFacts('42', '2026-12-07T00:00:00+07:00', '2026-12-14T00:00:00+07:00', ['7']);
    expect(facts.pending).toBe(1);
    expect(facts.approved).toBe(2);
    expect(facts.total).toBe(5);
    expect(facts.ranks.map((row) => row.keyword)).toEqual(['ptt ads']);
    expect(facts.alerts.map((alert) => alert.text)).toEqual(['canh bao']);
    expect(facts.avgPosition).toBe(4);
    expect(facts.top10).toBe(1);
    expect(facts.distribution?.tracked_total).toBe(1);
  });
});
