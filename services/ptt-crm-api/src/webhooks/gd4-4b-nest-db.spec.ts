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
    const mig = await pool.query(`SELECT 1 FROM schema_migrations WHERE version = 'gd4-4b-cpql-rev'`);
    if (!mig.rowCount) {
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
});
