
import { readFileSync } from 'fs';
import { join } from 'path';
import { AppConfigService } from '../config/app-config.service';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoAgentNodeRunner } from './seo-agent-node.runner';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoAgentService } from './seo-agent.service';
import { SeoResultsRepository } from './seo-results.repository';
import { AutomationEngineController } from '../automation-engine/automation-engine.controller';
const SQL_ROOT = join(__dirname, '../../../../deploy/sql');
const PREREQ = `
CREATE TABLE crm_customers (id BIGINT PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO crm_customers (id, name) VALUES (42, 'PTT Store');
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

CREATE SCHEMA seo_aeo;
CREATE TABLE seo_aeo.seo_projects (id SERIAL PRIMARY KEY, customer_id INT NOT NULL, name TEXT NOT NULL, status TEXT, owner_staff_id INT);
INSERT INTO seo_aeo.seo_projects (customer_id, name, status, owner_staff_id) VALUES (42, 'PTT Ads', 'active', 15);
`;
const files = ('automation-engine-w1.sql,seo-agent.sql,seo-agent-batch2.sql,seo-agent-batch3.sql,seo-agent-batch4.sql,seo-agent-batch5.sql').split(',');
const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');
(pgliteReady ? describe : describe.skip)('release probe', () => {

  async function setup() {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    const query = async (text: string, values?: unknown[]) => { const r = await pg.query<Record<string, unknown>>(text, values as never[]); return { rows: r.rows, rowCount: r.rows.length }; };
    await pg.exec(PREREQ);
    for (const f of files) await pg.exec(readFileSync(join(SQL_ROOT, f), 'utf8'));
    const executor = { query, connect: async () => ({ query, release() {} }) };
    const config = { databaseUrl: 'postgres://unused' } as AppConfigService;
    const repo = new SeoAgentRepository(config); const results = new SeoResultsRepository(config); const links = new SeoLinkRepository(config); const engine = new AutomationEngineRepository(config);
    for (const x of [repo, results, links, engine]) (x as any).useQueryExecutor(executor as never);
    const created: string[] = [];
    const notifications = { resolveUserId: async (id: string) => 'uid:' + id, create: async (i: any) => { created.push(i.user_id + '|' + i.link_href); } };
    const service = new SeoAgentService(repo, results, links, engine, notifications as never);
    const runner = new SeoAgentNodeRunner(repo, engine, results, links, service);
    const site = await query(`INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name, seo_project_id) VALUES (42,'pttads.vn','https://pttads.vn','PTT Ads',1) RETURNING id::text`);
    const siteId = String(site.rows[0].id);
    const wf = await query(`INSERT INTO automation_workflows (name, trigger_type) VALUES ('wf08','manual') RETURNING id::text`);
    const ex = await query(`INSERT INTO automation_workflow_executions (workflow_id, status) VALUES ($1::uuid,'waiting') RETURNING id::text`, [wf.rows[0].id]);
    const executionId = String(ex.rows[0].id);
    const result = await runner.run({ nodeType: 'seo_weekly_report', nodeKey: 'work_1', config: { site_id: siteId }, timeoutMs: 1000,
      execution: { id: executionId, customer_id: '42', project_id: null, client_id: null, context_json: {} } } as never);
    const itemId = String(result.output.seo_item_id);
    // approval node: runner service uses seo_proposal_ids from the context patch
    const ids = (result.contextPatch as any).seo_proposal_ids as string[];
    let approvalId: string | null = null;
    for (const id of ids ?? []) approvalId = await links.ensureApproval(id, 'approve_1');
    if (!approvalId) approvalId = await engine.insertApproval({ executionId, nodeKey: 'approve_1', customerId: '42', projectId: null, title: 'Báo cáo tuần', summary: '', payload: result.contextPatch, requestedBy: null, expiresAt: new Date(Date.now() + 3600e3) } as never);
    return { query, repo, links, engine, service, created, itemId, approvalId: String(approvalId), executionId, result };
  }
  it('item-side approval resolves the linked engine approval, resumes the run, and notifies requester-side owners', async () => {
    const s = await setup();
    const item = await s.query(`SELECT kind, status, severity, execution_id::text, approval_id::text FROM seo_agent_items WHERE id=$1::uuid`, [s.itemId]);
    expect(item.rows[0]).toMatchObject({ kind: 'report', status: 'pending', execution_id: s.executionId, approval_id: s.approvalId });
    const scope = { restricted: false, allowedClientIds: [] };
    const before = await s.service.listReports(scope, { customerId: '42' });
    expect((before as any).rows[0].status).toBe('pending_approval');
    const decided = await s.service.decide(s.itemId, { restricted: false, allowedClientIds: [] }, 'CEO', 'approved', null, 'ceo@ptt.test', 'user-ceo');
    const ap = await s.query(`SELECT status FROM automation_approvals WHERE id=$1::uuid`, [s.approvalId]);
    const exe = await s.query(`SELECT status FROM automation_workflow_executions WHERE id=$1::uuid`, [s.executionId]);
    expect(decided.status).toBe('approved');
    expect(ap.rows[0].status).toBe('approved');
    expect(exe.rows[0].status).toBe('pending');
    expect(s.created.filter((row) => row.startsWith('uid:user-ceo|')).length).toBe(1);
    expect(s.created.some((row) => row.startsWith('uid:15|'))).toBe(true);
    const after = await s.service.listReports(scope, { customerId: '42' });
    expect((after as any).rows[0].status).toBe('approved');
    expect(((await s.service.getReport(String(s.result.output.report_id), scope)) as any).status).toBe('approved');
    const listed = await s.service.listItems({ restricted: false, allowedClientIds: [] }, { tab: 'reports' });
    expect((listed as any).rows.map((r: any) => [r.kind, r.status])).toEqual([['report', 'approved']]);
    const pdf = await s.service.reportPdf(String(s.result.output.report_id), { restricted: false, allowedClientIds: [] });
    const exp = await s.service.exportWorkbook({ restricted: false, allowedClientIds: [] }, { customerId: '42' } as never);
    console.log('A FILES pdf', (pdf as any).length, 'xlsx', (exp as any).length);
  }, 60000);
  it('approvals-page approval goes through decideLinked and still notifies', async () => {
    const s = await setup();
    const staffAuth = { me: async () => ({ id: 'user-ceo', email: 'ceo@ptt.test', position_code: 'CEO' }) };
    const controller = new AutomationEngineController(s.engine, staffAuth as never, {} as never, {} as never, s.service, s.links);
    const res = await controller.approve({ staffUser: { sub: 'user-ceo' } } as never, s.approvalId, {});
    const it2 = await s.query(`SELECT status FROM seo_agent_items WHERE id=$1::uuid`, [s.itemId]);
    const exe = await s.query(`SELECT status FROM automation_workflow_executions WHERE id=$1::uuid`, [s.executionId]);
    expect(res.data.status).toBe('approved');
    expect(it2.rows[0].status).toBe('approved');
    expect(exe.rows[0].status).toBe('pending');
    expect(s.created.filter((row) => row.startsWith('uid:user-ceo|')).length).toBe(1);
    expect(s.created.some((row) => row.startsWith('uid:15|'))).toBe(true);
  }, 60000);
});
