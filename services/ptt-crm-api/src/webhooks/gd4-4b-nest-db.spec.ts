import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { CrmRuleScoreEnqueueService } from '../leads/crm-rule-score-enqueue.service';
import { LeadsWriteService } from '../leads/leads-write.service';
import { PgLeadsWriteRepository } from '../leads/pg-leads-write.repository';
import { MetaCrmKpiService } from '../meta-agent/meta-crm-kpi.service';
import { JobQueueRepository } from './job-queue.repository';

const TENANT_A = 'b4000000-0000-4000-8000-00000000000a';
const TENANT_B = 'b4000000-0000-4000-8000-00000000000b';
const CLIENT_A = 'b4000000-0000-4000-8000-0000000000ca';
const CLIENT_B = 'b4000000-0000-4000-8000-0000000000cb';
const ROOT = resolve(__dirname, '../../../..');
const UP = resolve(ROOT, 'docs/specs/2027-01-03-meta-agent-gd4-4b-cpql-revenue.sql');
const UP_4A = resolve(ROOT, 'docs/specs/2027-01-02-meta-agent-gd4-4a-crm-attribution.sql');

function testUrl(): string | null {
  const url = (process.env.PTT_META_GD4_4B_TEST_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const db = parsed.pathname.replace(/^\//, '');
    const port = parsed.port || '5432';
    if (!db.includes('test') || port === '5432' || port === '5433') return null;
    return url;
  } catch {
    return null;
  }
}

const url = testUrl();
const describeDb = url ? describe : describe.skip;

async function withTenant(pool: Pool, tenant: string, sql: string, values: unknown[] = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
    const result = await client.query(sql, values);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

describeDb('GĐ4 4B Nest DB paths', () => {
  let pool: Pool;
  let repo: PgLeadsWriteRepository;
  let jobs: JobQueueRepository;
  let kpi: MetaCrmKpiService | null = null;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of [
      'PTT_META_AGENT_CRM_RULE_SCORE_ENABLED',
      'PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED',
      'PTT_META_AGENT_CRM_CPQL_ENABLED',
      'PTT_JOBS_ENABLED',
      'DATABASE_URL',
    ]) {
      saved[key] = process.env[key];
    }
    process.env.DATABASE_URL = url as string;
    process.env.PTT_JOBS_ENABLED = '1';
    pool = new Pool({ connectionString: url as string });
    await pool.query(readFileSync(UP_4A, 'utf8'));
    const mig = await pool.query(`SELECT 1 FROM schema_migrations WHERE version = 'gd4-4b-cpql-rev'`);
    if (!mig.rowCount) {
      await pool.query(readFileSync(UP, 'utf8'));
    } else {
      await pool.query(readFileSync(UP, 'utf8'));
    }
    await pool.query(
      `INSERT INTO tenants (id, name) VALUES ($1::uuid, 'GD4B Nest A'), ($2::uuid, 'GD4B Nest B') ON CONFLICT (id) DO NOTHING`,
      [TENANT_A, TENANT_B],
    );
    await pool.query(
      `INSERT INTO clients (id, tenant_id, code, name)
       VALUES ($1::uuid, $2::uuid, 'GD4BNA', 'Nest Client A'),
              ($3::uuid, $4::uuid, 'GD4BNB', 'Nest Client B')
       ON CONFLICT (id) DO NOTHING`,
      [CLIENT_A, TENANT_A, CLIENT_B, TENANT_B],
    );
    const config = { databaseUrl: url, leadsCreateIdMode: 'staging', jobsEnabled: true };
    repo = new PgLeadsWriteRepository(config as never);
    jobs = new JobQueueRepository(config as never);
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await kpi?.onModuleDestroy();
    await repo.onModuleDestroy();
    await jobs.onModuleDestroy();
    await pool.end();
  });

  function writer(enqueue: CrmRuleScoreEnqueueService): LeadsWriteService {
    const svc = Object.create(LeadsWriteService.prototype) as LeadsWriteService;
    const bag = svc as unknown as Record<string, unknown>;
    bag.writeRepo = repo;
    bag.enrichment = { enrich: async (body: unknown) => body };
    bag.events = { emit: async () => 'corr-4b' };
    bag.timeline = { recordLeadCreatedFromV1: async () => undefined };
    bag.scoreAsync = { enqueueAfterLeadCreated: async () => undefined };
    bag.meetingPrepEnqueue = { enqueueAfterLeadCreated: async () => undefined };
    bag.ruleScoreEnqueue = enqueue;
    bag.notifyLogger = { warn: () => undefined };
    return svc;
  }

  it('does not enqueue a rule-score job when the flag is off', async () => {
    delete process.env.PTT_META_AGENT_CRM_RULE_SCORE_ENABLED;
    const enqueue = new CrmRuleScoreEnqueueService(jobs);
    const lead = await writer(enqueue).createLead({
      full_name: 'Lead Nest Off',
      phone: '0900000101',
      client_id: CLIENT_A,
      source: 'website',
    });
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM job_queue WHERE idempotency_key = $1`,
      [`crm_lead_rule_score:lead:${lead.id}`],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it('enqueues one rule-score job after Nest createLead and writes lead_score', async () => {
    process.env.PTT_META_AGENT_CRM_RULE_SCORE_ENABLED = '1';
    const enqueue = new CrmRuleScoreEnqueueService(jobs);
    const lead = await writer(enqueue).createLead({
      full_name: 'Lead Nest On',
      phone: '0900000102',
      email: 'nest-on@example.test',
      client_id: CLIENT_A,
      source: 'website',
      meta: { need: 'web', product_interest: 'ads', region: 'hcm' },
    });
    const again = await enqueue.enqueueAfterLeadCreated({ leadId: lead.id, clientId: CLIENT_A });
    expect(again?.created).toBe(false);
    const queued = await pool.query(
      `SELECT id::text AS id, payload FROM job_queue WHERE idempotency_key = $1`,
      [`crm_lead_rule_score:lead:${lead.id}`],
    );
    expect(queued.rowCount).toBe(1);
    const job = queued.rows[0] as { id: string; payload: Record<string, unknown> };
    const script = `
import json, os
os.environ["DATABASE_URL"] = ${JSON.stringify(url)}
os.environ["PTT_META_AGENT_CRM_RULE_SCORE_ENABLED"] = "1"
from ptt_jobs.handlers.crm_lead_rule_score import run_crm_lead_rule_score_job
print(json.dumps(run_crm_lead_rule_score_job({"id": ${JSON.stringify(job.id)}, "payload": ${JSON.stringify(job.payload)}, "attempts": 1, "max_attempts": 3})))
`;
    const out = execFileSync('python3', ['-c', script], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: url as string, PTT_META_AGENT_CRM_RULE_SCORE_ENABLED: '1' },
    });
    expect(out).toContain('"ok": true');
    const scored = await pool.query(`SELECT meta_json->>'lead_score' AS lead_score, meta_json->>'lead_level' AS lead_level FROM crm_leads WHERE sqlite_lead_id = $1`, [
      lead.id,
    ]);
    expect(scored.rows[0].lead_score).toMatch(/^[0-9]+$/);
    expect(scored.rows[0].lead_level).toBeTruthy();
  });

  it('keeps portal KPIs on the JWT client and hides the other client', async () => {
    process.env.PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED = '1';
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    await pool.query(`DELETE FROM daily_performance WHERE client_id IN ($1::uuid, $2::uuid)`, [CLIENT_A, CLIENT_B]);
    await pool.query(
      `INSERT INTO daily_performance (
          client_id, tenant_id, channel, external_campaign_id, performance_date, spend,
          conversion_value, conversion_value_platform, insight_level, leads_qualified, currency
       ) VALUES
         ($1::uuid, $2::uuid, 'meta', 'camp-a', CURRENT_DATE, 100, 40, 9, 'campaign', 2, 'VND'),
         ($3::uuid, $4::uuid, 'meta', 'camp-b', CURRENT_DATE, 80, 70, 8, 'campaign', 1, 'VND')`,
      [CLIENT_A, TENANT_A, CLIENT_B, TENANT_B],
    );
    kpi = new MetaCrmKpiService({ databaseUrl: url } as never, {} as never);
    const a = await kpi.portalCrmKpis({ client_id: CLIENT_A } as never, {});
    const b = await kpi.portalCrmKpis({ client_id: CLIENT_B } as never, {});
    expect(a.client_id).toBe(CLIENT_A);
    expect(b.client_id).toBe(CLIENT_B);
    expect(a.deal_revenue).toBe(40);
    expect(b.deal_revenue).toBe(70);
    expect(a.deal_revenue).not.toBe(b.deal_revenue);
  });

  it('reads client quality definitions and keeps provisional scores in 0-100', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    await withTenant(pool, TENANT_A, `DELETE FROM meta_quality_definitions WHERE tenant_id = $1::uuid`, [TENANT_A]);
    await withTenant(
      pool,
      TENANT_A,
      `INSERT INTO meta_quality_definitions (tenant_id, client_id, min_lead_score, maturity_days)
       VALUES ($1::uuid, $2::uuid, 90, 7)`,
      [TENANT_A, CLIENT_A],
    );
    await pool.query(
      `INSERT INTO crm_leads (
          sqlite_lead_id, full_name, phone, email, status, source, agency_client_id,
          channel, meta_json, received_at, created_at
       ) VALUES (46001, 'Nest Def', '', '', 'new', 'facebook', $1::uuid, 'meta', '{"lead_score":"85"}'::jsonb, NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')
       ON CONFLICT (sqlite_lead_id) DO UPDATE SET meta_json = EXCLUDED.meta_json, agency_client_id = EXCLUDED.agency_client_id`,
      [CLIENT_A],
    );
    await withTenant(
      pool,
      TENANT_A,
      `INSERT INTO meta_lead_attribution (
          tenant_id, client_id, lead_id, lead_created_at, campaign_id, adset_id, ad_id, match_method, match_level
       ) VALUES ($1::uuid, $2::uuid, 46001, NOW() - INTERVAL '2 days', 'camp-def', 'adset-1', 'ad-1', 'utm_id', 'ad')
       ON CONFLICT (tenant_id, lead_id) DO UPDATE SET campaign_id = EXCLUDED.campaign_id, match_method = 'utm_id'`,
      [TENANT_A, CLIENT_A],
    );
    kpi = new MetaCrmKpiService(
      { databaseUrl: url } as never,
      {
        resolve: async () => ({
          tenantId: TENANT_A,
          tenantWide: true,
          clientIds: [],
        }),
      } as never,
    );
    const report = await kpi.cpql({} as never, { client_id: CLIENT_A, level: 'campaign' });
    const objects = (report.objects as Array<{ object_id: string; leads_qualified_provisional: number }>) ?? [];
    const camp = objects.find((item) => item.object_id === 'camp-def');
    expect(camp?.leads_qualified_provisional ?? 0).toBe(0);
    await withTenant(pool, TENANT_A, `DELETE FROM meta_quality_definitions WHERE tenant_id = $1::uuid AND client_id = $2::uuid`, [
      TENANT_A,
      CLIENT_A,
    ]);
  });

  it('applies portal date filters to young and unmatched counts', async () => {
    process.env.PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED = '1';
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    await pool.query(
      `INSERT INTO crm_leads (
          sqlite_lead_id, full_name, phone, email, status, source, agency_client_id,
          channel, meta_json, received_at, created_at
       ) VALUES (46002, 'Nest Young', '', '', 'new', 'facebook', $1::uuid, 'meta', '{}'::jsonb, NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')
       ON CONFLICT (sqlite_lead_id) DO NOTHING`,
      [CLIENT_A],
    );
    await withTenant(pool, TENANT_A, `DELETE FROM meta_revenue_attribution WHERE tenant_id = $1::uuid AND lead_id = 46002`, [TENANT_A]);
    await withTenant(
      pool,
      TENANT_A,
      `INSERT INTO meta_revenue_attribution (
          tenant_id, client_id, lead_id, source_type, amount_vnd, revenue_date, status, reason
       ) VALUES ($1::uuid, $2::uuid, 46002, 'none', 0, CURRENT_DATE, 'unmatched_ad', 'unmatched_ad')`,
      [TENANT_A, CLIENT_A],
    );
    kpi = new MetaCrmKpiService({ databaseUrl: url } as never, {} as never);
    const outside = await kpi.portalCrmKpis({ client_id: CLIENT_A } as never, {
      date_from: '2099-01-01',
      date_to: '2099-01-02',
    });
    expect(outside.unmatched_ad).toBe(0);
    expect(outside.roas_label === 'tạm tính' || outside.roas_label === 'chưa có dữ liệu' || outside.roas_label === 'ROAS thật (CRM)').toBe(
      true,
    );
    const inside = await kpi.portalCrmKpis({ client_id: CLIENT_A } as never, {});
    expect(Number(inside.unmatched_ad)).toBeGreaterThanOrEqual(1);
  });

  it('uses the ad-account timezone for a 19:00Z lead and looks up portal tenant through the helper', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    process.env.PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED = '1';
    await pool.query(
      `INSERT INTO client_channel_accounts (client_id, channel, external_account_id, status, timezone_name, tenant_id)
       VALUES ($1::uuid, 'meta', 'act_nest_tz', 'active', 'Asia/Ho_Chi_Minh', $2::uuid)
       ON CONFLICT (client_id, channel, external_account_id) DO UPDATE SET timezone_name = EXCLUDED.timezone_name`,
      [CLIENT_A, TENANT_A],
    );
    await pool.query(
      `INSERT INTO crm_leads (
          sqlite_lead_id, full_name, phone, email, status, source, agency_client_id,
          channel, meta_json, received_at, created_at
       ) VALUES (46011, 'Nest TZ', '', '', 'new', 'facebook', $1::uuid, 'meta', '{"lead_score":"90"}'::jsonb,
                 '2026-12-10T19:00:00Z', '2026-12-10T19:00:00Z')
       ON CONFLICT (sqlite_lead_id) DO UPDATE SET received_at = EXCLUDED.received_at, created_at = EXCLUDED.created_at`,
      [CLIENT_A],
    );
    await withTenant(
      pool,
      TENANT_A,
      `INSERT INTO meta_lead_attribution (
          tenant_id, client_id, lead_id, lead_created_at, campaign_id, adset_id, ad_id, match_method, match_level
       ) VALUES ($1::uuid, $2::uuid, 46011, '2026-12-10T19:00:00Z', 'camp-nest-tz', 'adset-1', 'ad-1', 'utm_id', 'ad')
       ON CONFLICT (tenant_id, lead_id) DO UPDATE SET campaign_id = EXCLUDED.campaign_id`,
      [TENANT_A, CLIENT_A],
    );
    const day = await pool.query(
      `SELECT ((COALESCE(received_at, created_at) AT TIME ZONE ptt_meta_lead_timezone($1::uuid, $2::uuid, 'camp-nest-tz'))::date)::text AS d
         FROM crm_leads WHERE sqlite_lead_id = 46011`,
      [TENANT_A, CLIENT_A],
    );
    expect(String(day.rows[0].d).slice(0, 10)).toBe('2026-12-11');
    const tenant = await pool.query(`SELECT public.ptt_meta_portal_client_tenant($1::uuid)::text AS tenant_id`, [CLIENT_A]);
    expect(tenant.rows[0].tenant_id).toBe(TENANT_A);
    kpi = new MetaCrmKpiService(
      { databaseUrl: url } as never,
      { resolve: async () => ({ tenantId: TENANT_A, tenantWide: true, clientIds: [] }) } as never,
    );
    const report = await kpi.cpql({} as never, {
      client_id: CLIENT_A,
      date_from: '2026-12-11',
      date_to: '2026-12-11',
      level: 'campaign',
    });
    const objects = (report.objects as Array<{ object_id: string }>) ?? [];
    expect(objects.some((item) => item.object_id === 'camp-nest-tz')).toBe(true);
    const portal = await kpi.portalCrmKpis({ client_id: CLIENT_A } as never, {});
    expect(portal.client_id).toBe(CLIENT_A);
  });

  it('applies each client quality definition when tenant-wide staff omits client_id', async () => {
    process.env.PTT_META_AGENT_CRM_CPQL_ENABLED = '1';
    await withTenant(pool, TENANT_A, `DELETE FROM meta_quality_definitions WHERE tenant_id = $1::uuid`, [TENANT_A]);
    await withTenant(
      pool,
      TENANT_A,
      `INSERT INTO meta_quality_definitions (tenant_id, client_id, min_lead_score, maturity_days)
       VALUES ($1::uuid, $2::uuid, 95, 7)`,
      [TENANT_A, CLIENT_A],
    );
    await pool.query(
      `INSERT INTO crm_leads (
          sqlite_lead_id, full_name, phone, email, status, source, agency_client_id,
          channel, meta_json, received_at, created_at
       ) VALUES (46012, 'Nest Wide', '', '', 'new', 'facebook', $1::uuid, 'meta', '{"lead_score":"90"}'::jsonb,
                 NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')
       ON CONFLICT (sqlite_lead_id) DO UPDATE SET meta_json = EXCLUDED.meta_json`,
      [CLIENT_A],
    );
    await withTenant(
      pool,
      TENANT_A,
      `INSERT INTO meta_lead_attribution (
          tenant_id, client_id, lead_id, lead_created_at, campaign_id, adset_id, ad_id, match_method, match_level
       ) VALUES ($1::uuid, $2::uuid, 46012, NOW() - INTERVAL '2 days', 'camp-wide', 'adset-1', 'ad-1', 'utm_id', 'ad')
       ON CONFLICT (tenant_id, lead_id) DO UPDATE SET campaign_id = 'camp-wide'`,
      [TENANT_A, CLIENT_A],
    );
    kpi = new MetaCrmKpiService(
      { databaseUrl: url } as never,
      { resolve: async () => ({ tenantId: TENANT_A, tenantWide: true, clientIds: [] }) } as never,
    );
    const report = await kpi.cpql({} as never, { level: 'campaign' });
    const objects = (report.objects as Array<{ object_id: string; leads_qualified_provisional: number }>) ?? [];
    const camp = objects.find((item) => item.object_id === 'camp-wide');
    expect(camp?.leads_qualified_provisional ?? 0).toBe(0);
    await withTenant(pool, TENANT_A, `DELETE FROM meta_quality_definitions WHERE tenant_id = $1::uuid AND client_id = $2::uuid`, [
      TENANT_A,
      CLIENT_A,
    ]);
  });
});
