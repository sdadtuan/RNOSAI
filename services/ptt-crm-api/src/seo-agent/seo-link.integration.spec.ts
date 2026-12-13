import { readFileSync } from 'fs';
import { join } from 'path';
import { AppConfigService } from '../config/app-config.service';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { SeoAgentNodeRunner } from './seo-agent-node.runner';
import { SeoAgentRepository } from './seo-agent.repository';
import { budgetLockDay, SeoLinkRepository } from './seo-link.repository';
import { SeoAgentService } from './seo-agent.service';
import { SeoResultsRepository } from './seo-results.repository';

const SQL_ROOT = join(__dirname, '../../../../deploy/sql');
const PRECHECK = readFileSync(join(SQL_ROOT, 'seo-agent-batch4-precheck.sql'), 'utf8');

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
`;

function statements(sql: string): string[] {
  return sql.split(/;\s*\n/).map((part) => part.trim()).filter((part) => part.replace(/--[^\n]*/g, '').trim().length > 0);
}

describe('seo-agent batch4 precheck is read-only', () => {
  it('contains only SELECT statements', () => {
    const executable = PRECHECK.replace(/--[^\n]*/g, '');
    expect(executable).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i);
  });

});

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

(pgliteReady ? describe : describe.skip)('seo item approvals, expiry, and budget reserve', () => {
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
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch3.sql'), 'utf8'));
    const executor = { query, connect: async () => ({ query, release() {} }) };
    const config = { databaseUrl: 'postgres://unused' } as AppConfigService;
    const repo = new SeoAgentRepository(config);
    const results = new SeoResultsRepository(config);
    const links = new SeoLinkRepository(config);
    const engine = new AutomationEngineRepository(config);
    repo.useQueryExecutor(executor as never);
    results.useQueryExecutor(executor as never);
    links.useQueryExecutor(executor as never);
    engine.useQueryExecutor(executor as never);
    return { pg, query, repo, results, links, engine };
  }

  async function applyBatch4(pg: { exec: (sql: string) => Promise<unknown> }) {
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch4.sql'), 'utf8'));
  }

  it('applies batch 4 twice, rolls back with an open alert, and applies it again', async () => {
    const { pg, query } = await database();
    const forward = readFileSync(join(SQL_ROOT, 'seo-agent-batch4.sql'), 'utf8');
    await pg.exec(forward);
    await pg.exec(forward);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'open.example', 'https://open.example', 'Open') RETURNING id::text`,
    );
    await query(
      `INSERT INTO seo_agent_items (customer_id, site_id, proposal_type, severity, title, status, kind, expires_at)
       VALUES (42, $1::uuid, 'alert', 'high', 'Open alert', 'open', 'alert', NULL)`,
      [site.rows[0].id],
    );
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch4-rollback.sql'), 'utf8'));
    const kind = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'seo_agent_items' AND column_name = 'kind'`);
    expect(kind.rows).toHaveLength(0);
    const stillOpen = await query(`SELECT status FROM seo_agent_items`);
    expect(stillOpen.rows[0].status).toBe('open');
    const pages = await query(`SELECT to_regclass('public.seo_agent_pages')::text AS reg`);
    expect(pages.rows[0].reg).toBe('seo_agent_pages');
    await pg.exec(forward);
    const restored = await query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'seo_agent_items' AND column_name = 'kind'`);
    expect(restored.rows).toHaveLength(1);
  });

  it('links each proposal and report to its own approval and decides from either side', async () => {
    const { pg, query, links } = await database();
    await applyBatch4(pg);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'decide.example', 'https://decide.example', 'Decide') RETURNING id::text`,
    );
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'waiting', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const siteId = String(site.rows[0].id);
    const executionId = String(execution.rows[0].id);
    const proposal = await links.insertLinkedItem(itemInput({
      siteId, executionId, kind: 'proposal', proposalType: 'technical_fix', title: 'Sửa title', externalRef: 'tech:1',
    }));
    const report = await links.insertLinkedItem(itemInput({
      siteId, executionId, kind: 'report', proposalType: 'report', title: 'Báo cáo', externalRef: 'report:1',
    }));
    const alert = await links.insertLinkedItem(itemInput({
      siteId, executionId, kind: 'alert', proposalType: 'alert', title: 'Cảnh báo', externalRef: 'alert:1', expiresAt: null,
    }));
    expect(proposal.approvalId).toBeTruthy();
    expect(report.approvalId).toBeTruthy();
    expect(proposal.approvalId).not.toBe(report.approvalId);
    expect(alert.approvalId).toBeNull();
    const linked = await query(
      `SELECT i.id::text, i.approval_id::text, a.payload_json->>'seo_item_id' AS pointed, i.expires_at
         FROM seo_agent_items i
         LEFT JOIN automation_approvals a ON a.id = i.approval_id
        WHERE i.id = ANY($1::uuid[])`,
      [[proposal.itemId, report.itemId, alert.itemId]],
    );
    const byId = new Map(linked.rows.map((row) => [String(row.id), row]));
    expect(byId.get(proposal.itemId)?.pointed).toBe(proposal.itemId);
    expect(byId.get(report.itemId)?.pointed).toBe(report.itemId);
    expect(byId.get(alert.itemId)?.expires_at).toBeNull();
    const decided = await links.decideLinked({ itemId: proposal.itemId, decision: 'approved', note: null, actor: 'ceo@ptt.test' });
    expect(decided.status).toBe('approved');
    expect(decided.resumed).toBe(false);
    const approval = await query(`SELECT status FROM automation_approvals WHERE id = $1::uuid`, [proposal.approvalId]);
    const exec = await query(`SELECT status FROM automation_workflow_executions WHERE id = $1::uuid`, [executionId]);
    expect(approval.rows[0].status).toBe('approved');
    expect(exec.rows[0].status).toBe('waiting');
    const fromApproval = await links.decideLinked({ approvalId: report.approvalId, decision: 'rejected', note: 'không', actor: 'ceo@ptt.test' });
    expect(fromApproval.itemId).toBe(report.itemId);
    const sibling = await query(`SELECT status FROM seo_agent_items WHERE id = $1::uuid`, [proposal.itemId]);
    expect(sibling.rows[0].status).toBe('approved');
    const cancelled = await query(`SELECT status, error_message FROM automation_workflow_executions WHERE id = $1::uuid`, [executionId]);
    expect(cancelled.rows[0].status).toBe('cancelled');
    expect(cancelled.rows[0].error_message).toBe('approval_rejected');
    const events = await links.listEvents(report.itemId);
    expect(events.map((row) => row.action)).toEqual(['created', 'rejected']);
  });

  it('rejects sibling proposals when one item cancels the execution', async () => {
    const { pg, query, links } = await database();
    await applyBatch4(pg);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'sib.example', 'https://sib.example', 'Sib') RETURNING id::text`,
    );
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'waiting', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const siteId = String(site.rows[0].id);
    const executionId = String(execution.rows[0].id);
    const first = await links.insertLinkedItem(itemInput({ siteId, executionId, kind: 'proposal', proposalType: 'content_brief', title: 'A', externalRef: 'brief:sib' }));
    const second = await links.insertLinkedItem(itemInput({ siteId, executionId, kind: 'proposal', proposalType: 'content_draft', title: 'B', externalRef: 'content_draft:sib' }));
    await links.decideLinked({ itemId: first.itemId, decision: 'rejected', note: 'không', actor: 'ceo@ptt.test' });
    const rows = await query(`SELECT id::text, status FROM seo_agent_items`);
    const status = new Map(rows.rows.map((row) => [String(row.id), String(row.status)]));
    expect(status.get(first.itemId)).toBe('rejected');
    expect(status.get(second.itemId)).toBe('rejected');
    const sibling = await query(`SELECT decided_by, decision_note FROM seo_agent_items WHERE id = $1::uuid`, [second.itemId]);
    expect(sibling.rows[0].decided_by).toBe('system');
    expect(sibling.rows[0].decision_note).toBe('sibling_rejected');
    const approvalEvent = await query(
      `SELECT e.action FROM automation_approval_events e
         JOIN seo_agent_items i ON i.approval_id = e.approval_id
        WHERE i.id = $1::uuid AND e.note = 'sibling_rejected'`,
      [second.itemId],
    );
    expect(approvalEvent.rows).toHaveLength(1);
  });

  it('expires proposals with their approvals and notifies once inside 12 hours', async () => {
    const { pg, query, links } = await database();
    await applyBatch4(pg);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'ttl.example', 'https://ttl.example', 'TTL') RETURNING id::text`,
    );
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'waiting', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const siteId = String(site.rows[0].id);
    const executionId = String(execution.rows[0].id);
    const due = await links.insertLinkedItem(itemInput({
      siteId, executionId, kind: 'proposal', proposalType: 'onpage', title: 'Hết hạn', externalRef: 'onpage:1',
      expiresAt: new Date(Date.now() - 60_000),
    }));
    await links.insertLinkedItem(itemInput({
      siteId, executionId, kind: 'alert', proposalType: 'alert', title: 'Vẫn mở', externalRef: 'alert:2',
    }));
    const soon = await links.insertLinkedItem(itemInput({
      siteId, executionId: null, kind: 'proposal', proposalType: 'schema_jsonld', title: 'Sắp hết hạn', externalRef: 'schema:1',
      expiresAt: new Date(Date.now() + 6 * 3600_000),
    }));
    const first = await links.expireTogether();
    expect(first.expired).toEqual([due.itemId]);
    expect(first.expiring.map((row) => row.id)).toEqual([soon.itemId]);
    const second = await links.expireTogether();
    expect(second.expired).toEqual([]);
    expect(second.expiring).toEqual([]);
    const rows = await query(`SELECT id::text, status FROM seo_agent_items`);
    const status = new Map(rows.rows.map((row) => [String(row.id), String(row.status)]));
    expect(status.get(due.itemId)).toBe('expired');
    expect([...status.values()]).toContain('open');
    const approval = await query(`SELECT status FROM automation_approvals WHERE id = $1::uuid`, [due.approvalId]);
    expect(approval.rows[0].status).toBe('expired');
    const exec = await query(`SELECT status, error_message FROM automation_workflow_executions WHERE id = $1::uuid`, [executionId]);
    expect(exec.rows[0].status).toBe('cancelled');
    expect(exec.rows[0].error_message).toBe('approval_expired');
    const event = await query(`SELECT action FROM seo_agent_item_events WHERE item_id = $1::uuid AND action = 'expired'`, [due.itemId]);
    expect(event.rows).toHaveLength(1);
  });

  it('blocks a second reserve that would pass the cap', async () => {
    const { pg, query, links } = await database();
    await applyBatch4(pg);
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'running', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const caps = [
      { scope: 'global' as const, scopeId: null, provider: 'dataforseo' as const, dailyCapUsd: 1, monthlyCapUsd: 10, active: true },
      { scope: 'customer' as const, scopeId: '42', provider: 'dataforseo' as const, dailyCapUsd: 1, monthlyCapUsd: 10, active: true },
    ];
    const first = await links.reserve({
      executionId: String(execution.rows[0].id), nodeKey: 'work', provider: 'dataforseo', costUsd: 0.6,
      customerId: '42', projectId: null, caps,
    });
    const second = await links.reserve({
      executionId: String(execution.rows[0].id), nodeKey: 'work', provider: 'dataforseo', costUsd: 0.6,
      customerId: '42', projectId: null, caps,
    });
    expect(first.allow).toBe(true);
    expect(second.allow).toBe(false);
    const reserved = await query(`SELECT state, reserved_usd::float AS reserved FROM automation_cost_ledger`);
    expect(reserved.rows).toHaveLength(1);
    expect(reserved.rows[0].state).toBe('reserved');
    expect(Number(reserved.rows[0].reserved)).toBeCloseTo(0.6);
    await links.settle(String(first.ledgerId), 0.4);
    const settled = await query(`SELECT state, cost_usd::float AS cost FROM automation_cost_ledger`);
    expect(settled.rows[0].state).toBe('final');
    expect(Number(settled.rows[0].cost)).toBeCloseTo(0.4);
    const empty = await links.reserve({
      executionId: String(execution.rows[0].id), nodeKey: 'work', provider: 'openai', costUsd: 0,
      customerId: null, projectId: null, caps: [{ scope: 'global' as const, scopeId: null, provider: 'openai' as const, dailyCapUsd: 1, monthlyCapUsd: 10, active: true }],
    });
    expect(empty.allow).toBe(true);
    expect(empty.ledgerId).toBeNull();
    await links.recordFinal({ executionId: String(execution.rows[0].id), nodeKey: 'work', provider: 'openai', costUsd: 0.02, customerId: null, projectId: null });
    const actual = await query(`SELECT state, cost_usd::float AS cost FROM automation_cost_ledger WHERE provider = 'openai'`);
    expect(actual.rows[0].state).toBe('final');
    expect(Number(actual.rows[0].cost)).toBeCloseTo(0.02);
  });

  it('writes the 80 percent and waiting-budget alerts from the runner', async () => {
    const { pg, query, repo, results, links, engine } = await database();
    await applyBatch4(pg);
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch5.sql'), 'utf8'));
    await query(
      `INSERT INTO automation_budget_caps (scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active)
       VALUES ('global', '', 'dataforseo', 1, 10, TRUE)`,
    );
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'budget.example', 'https://budget.example', 'Budget') RETURNING id::text`,
    );
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const makeExecution = async () => {
      const row = await query(
        `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id, context_json)
         VALUES ($1::uuid, 'running', 42, $2::jsonb) RETURNING id::text`,
        [workflow.rows[0].id, JSON.stringify({ site_id: site.rows[0].id })],
      );
      return String(row.rows[0].id);
    };
    const runner = new SeoAgentNodeRunner(repo, engine, results, links);
    runner.http = () => Promise.reject(new Error('unmocked_network'));
    const warnedId = await makeExecution();
    const warned = await runner.run({
      nodeType: 'seo_keyword_research',
      nodeKey: 'keywords',
      config: { site_id: site.rows[0].id, estimated_cost_usd: 0.9 },
      timeoutMs: 1000,
      execution: executionRow(warnedId, String(site.rows[0].id)),
    });
    expect(warned.status).not.toBe('waiting_budget');
    await query(
      `INSERT INTO automation_cost_ledger (execution_id, node_key, provider, cost_usd, customer_id, state)
       VALUES ($1::uuid, 'keywords', 'dataforseo', 0.9, NULL, 'final')`,
      [warnedId],
    );
    const blocked = await runner.run({
      nodeType: 'seo_keyword_research',
      nodeKey: 'keywords',
      config: { site_id: site.rows[0].id, estimated_cost_usd: 0.6 },
      timeoutMs: 1000,
      execution: executionRow(await makeExecution(), String(site.rows[0].id)),
    });
    expect(blocked.status).toBe('waiting_budget');
    const alerts = await query(`SELECT title, payload_json->>'fingerprint' AS fingerprint FROM seo_agent_items WHERE kind = 'alert' ORDER BY created_at`);
    const fingerprints = alerts.rows.map((row) => String(row.fingerprint));
    expect(fingerprints.some((value) => value.startsWith('budget-80|dataforseo|'))).toBe(true);
    expect(fingerprints).toContain('budget-wait|dataforseo');
  });

  it('approves a subset of links and lists items with filters', async () => {
    const { pg, query, links } = await database();
    await applyBatch4(pg);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'links.example', 'https://links.example', 'Links') RETURNING id::text`,
    );
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'waiting', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const siteId = String(site.rows[0].id);
    const created = await links.insertLinkedItem(itemInput({
      siteId,
      executionId: String(execution.rows[0].id),
      kind: 'proposal',
      proposalType: 'internal_links',
      title: 'Link nội bộ spa',
      externalRef: 'links:run_1',
      payload: { run_id: 'run-1' },
    }));
    const first = await query(
      `INSERT INTO seo_agent_internal_link_suggestions (site_id, run_id, target_url, source_url, anchor_text, relevance, item_id)
       VALUES ($1::uuid, 'run-1', 'https://links.example/a', 'https://links.example/', 'a', 0.9, $2::uuid) RETURNING id::text`,
      [siteId, created.itemId],
    );
    await query(
      `INSERT INTO seo_agent_internal_link_suggestions (site_id, run_id, target_url, source_url, anchor_text, relevance, item_id)
       VALUES ($1::uuid, 'run-1', 'https://links.example/b', 'https://links.example/', 'b', 0.2, $2::uuid)`,
      [siteId, created.itemId],
    );
    const partial = await links.decideLinked({
      itemId: created.itemId,
      decision: 'approved_partial',
      note: 'chỉ trang a',
      actor: 'ceo@ptt.test',
      selectedIds: [String(first.rows[0].id)],
    });
    expect(partial.status).toBe('approved');
    const events = await links.listEvents(created.itemId);
    expect(events.map((row) => row.action)).toContain('approved_partial');
    const suggestions = await links.listLinks(created.itemId, 25, 0, '');
    expect(suggestions.total).toBe(2);
    expect(suggestions.selectedTotal).toBe(1);
    const listed = await links.listItems({ clientIds: null, tab: 'done', q: 'spa', limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    expect(listed.rows[0].external_ref).toBe('links:run_1');
    const counts = await links.itemCounts(null);
    expect((counts.tabs as { done: number }).done).toBe(1);
    await expect(links.decideLinked({
      itemId: created.itemId,
      decision: 'approved',
      note: null,
      actor: 'ceo@ptt.test',
      selectedIds: [],
      excludedIds: [],
    })).rejects.toMatchObject({ code: 'item_not_pending' });
  });

  it('filters the seo_projects serial without writing it into the spend-scope uuid', async () => {
    const { pg, query, links } = await database();
    await applyBatch4(pg);
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'waiting', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const matched = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name, seo_project_id)
       VALUES (42, 'serial.example', 'https://serial.example', 'Serial', 17) RETURNING id::text`,
    );
    const other = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name, seo_project_id)
       VALUES (42, 'other-serial.example', 'https://other-serial.example', 'Other', 18) RETURNING id::text`,
    );
    const executionId = String(execution.rows[0].id);
    const alert = await links.insertLinkedItem(itemInput({
      siteId: String(matched.rows[0].id), executionId, kind: 'alert', proposalType: 'alert', title: 'Alert serial', externalRef: 'alert:9',
    }));
    await links.insertLinkedItem(itemInput({
      siteId: String(other.rows[0].id), executionId, kind: 'proposal', proposalType: 'onpage', title: 'Khác', externalRef: 'onpage:9',
    }));
    const listed = await links.listItems({ clientIds: null, seoProjectId: '17', limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    expect(listed.rows[0].id).toBe(alert.itemId);
    expect(listed.rows[0].kind).toBe('alert');
    expect(listed.rows[0].external_ref).toBe('alert:9');
    expect(listed.rows[0].summary).toBe('Alert serial');
    expect(listed.rows[0].parent_item_id).toBeNull();
    expect(listed.rows[0].severity_group).toBe('warning');
    expect(listed.rows[0].seo_project_id).toBe('17');
    expect(listed.rows[0].project_id).toBeNull();
  });

  it('resumes one execution only after both approvals and enqueues from the SEO agent', async () => {
    const { pg, query, repo, links, engine } = await database();
    await applyBatch4(pg);
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS pgboss;
      CREATE TABLE IF NOT EXISTS pgboss.queue (name text PRIMARY KEY);
      INSERT INTO pgboss.queue (name) VALUES ('automation-run') ON CONFLICT DO NOTHING;
      CREATE TABLE IF NOT EXISTS pgboss.job (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        data jsonb,
        start_after timestamptz,
        retry_limit int,
        retry_delay int,
        retry_backoff boolean
      );
    `);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'pair.example', 'https://pair.example', 'Pair') RETURNING id::text`,
    );
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'waiting', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const executionId = String(execution.rows[0].id);
    const brief = await links.insertLinkedItem(itemInput({
      siteId: String(site.rows[0].id), executionId, kind: 'proposal', proposalType: 'content_brief', title: 'Brief', externalRef: 'brief:1',
    }));
    const draft = await links.insertLinkedItem(itemInput({
      siteId: String(site.rows[0].id), executionId, kind: 'proposal', proposalType: 'content_draft', title: 'Draft', externalRef: 'content_draft:1',
    }));
    const first = await links.decideLinked({ itemId: brief.itemId, decision: 'approved', note: null, actor: 'ceo@ptt.test' });
    expect(first.resumed).toBe(false);
    const stillWaiting = await query(`SELECT status FROM automation_workflow_executions WHERE id = $1::uuid`, [executionId]);
    expect(stillWaiting.rows[0].status).toBe('waiting');
    const service = new SeoAgentService(repo, undefined, links, engine);
    const second = await service.decide(draft.itemId, { restricted: false, allowedClientIds: [] }, 'ceo', 'approved', null, 'ceo@ptt.test');
    expect(second?.status).toBe('approved');
    const resumed = await query(`SELECT status FROM automation_workflow_executions WHERE id = $1::uuid`, [executionId]);
    expect(resumed.rows[0].status).toBe('pending');
    const jobs = await query(`SELECT data->>'executionId' AS execution_id FROM pgboss.job`);
    expect(jobs.rows.map((row) => String(row.execution_id))).toContain(executionId);
    const finished = await query(
      `UPDATE automation_workflow_executions SET status = 'succeeded', ended_at = NOW() WHERE id = $1::uuid RETURNING id::text`,
      [executionId],
    );
    expect(finished.rows).toHaveLength(1);
    const late = await links.insertLinkedItem(itemInput({
      siteId: String(site.rows[0].id), executionId, kind: 'proposal', proposalType: 'onpage', title: 'Late', externalRef: 'onpage:late',
      expiresAt: new Date(Date.now() - 1000),
    }));
    await links.expireTogether({ notify: false, itemId: late.itemId });
    const untouched = await query(`SELECT status FROM automation_workflow_executions WHERE id = $1::uuid`, [executionId]);
    expect(untouched.rows[0].status).toBe('succeeded');
  });

  it('expires a due item from the list without marking the 12 hour notice', async () => {
    const { pg, query, repo, links } = await database();
    await applyBatch4(pg);
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'lazy.example', 'https://lazy.example', 'Lazy') RETURNING id::text`,
    );
    const due = await links.insertLinkedItem(itemInput({
      siteId: String(site.rows[0].id), executionId: null, kind: 'proposal', proposalType: 'onpage', title: 'Quá hạn', externalRef: 'onpage:lazy',
      expiresAt: new Date(Date.now() - 1000),
    }));
    const soon = await links.insertLinkedItem(itemInput({
      siteId: String(site.rows[0].id), executionId: null, kind: 'proposal', proposalType: 'onpage', title: 'Sắp', externalRef: 'onpage:soon',
      expiresAt: new Date(Date.now() + 3 * 3600_000),
    }));
    const service = new SeoAgentService(repo, undefined, links);
    await service.listItems({ restricted: false, allowedClientIds: [] }, {});
    const rows = await query(`SELECT id::text, status, expiring_notified_at FROM seo_agent_items`);
    const byId = new Map(rows.rows.map((row) => [String(row.id), row]));
    expect(byId.get(due.itemId)?.status).toBe('expired');
    expect(byId.get(due.itemId)?.expiring_notified_at).toBeNull();
    expect(byId.get(soon.itemId)?.status).toBe('pending');
    expect(byId.get(soon.itemId)?.expiring_notified_at).toBeNull();
    const fix = await links.insertLinkedItem(itemInput({
      siteId: String(site.rows[0].id), executionId: null, kind: 'proposal', proposalType: 'technical_fix', title: 'Không phải link', externalRef: 'tech:partial',
    }));
    const decided = await links.decideLinked({
      itemId: fix.itemId, decision: 'approved', note: null, actor: 'ceo@ptt.test', selectedIds: [fix.itemId],
    });
    expect(decided.status).toBe('approved');
    const events = await links.listEvents(fix.itemId);
    expect(events.map((row) => row.action)).toContain('approved');
    expect(events.map((row) => row.action)).not.toContain('approved_partial');
  });

  it('locks the global provider day before the customer and before spend', async () => {
    const { pg, query } = await database();
    await applyBatch4(pg);
    const workflow = await query(`INSERT INTO automation_workflows (name, trigger_type, status) VALUES ('SEO', 'manual', 'active') RETURNING id::text`);
    const execution = await query(
      `INSERT INTO automation_workflow_executions (workflow_id, status, customer_id) VALUES ($1::uuid, 'running', 42) RETURNING id::text`,
      [workflow.rows[0].id],
    );
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const traced = new SeoLinkRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    const record = async (text: string, values?: unknown[]) => {
      seen.push({ sql: text, params: values ?? [] });
      return query(text, values);
    };
    traced.useQueryExecutor({ query: record, connect: async () => ({ query: record, release() {} }) } as never);
    const caps = [
      { scope: 'global' as const, scopeId: null, provider: 'dataforseo' as const, dailyCapUsd: 5, monthlyCapUsd: 10, active: true },
      { scope: 'customer' as const, scopeId: '42', provider: 'dataforseo' as const, dailyCapUsd: 5, monthlyCapUsd: 10, active: true },
    ];
    const held = await traced.reserve({
      executionId: String(execution.rows[0].id), nodeKey: 'work', provider: 'dataforseo', costUsd: 0.2,
      customerId: '42', projectId: null, caps,
    });
    expect(held.allow).toBe(true);
    const locks = seen.filter((call) => call.sql.includes('pg_advisory_xact_lock'));
    const spendAt = seen.findIndex((call) => call.sql.includes('FROM automation_cost_ledger'));
    const day = budgetLockDay();
    expect(locks[0]?.params[0]).toBe(`dataforseo|${day}`);
    expect(locks[1]?.params[0]).toBe(`dataforseo|customer|42|${day}`);
    expect(seen.findIndex((call) => call.sql.includes('pg_advisory_xact_lock'))).toBeLessThan(spendAt);
    const zero = await traced.reserve({
      executionId: String(execution.rows[0].id), nodeKey: 'work', provider: 'dataforseo', costUsd: 0,
      customerId: '42', projectId: null, caps,
    });
    expect(zero.allow).toBe(true);
    expect(zero.ledgerId).toBeNull();
  });

  it('loads the latest technical score for the drop alert', async () => {
    const { pg, query, repo } = await database();
    await applyBatch4(pg);
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent-batch5.sql'), 'utf8'));
    const site = await query(
      `INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
       VALUES (42, 'score.example', 'https://score.example', 'Score') RETURNING id::text`,
    );
    await query(
      `INSERT INTO seo_agent_audits (site_id, audit_type, score) VALUES ($1::uuid, 'technical', 82)`,
      [site.rows[0].id],
    );
    const loaded = await repo.loadStore(String(site.rows[0].id));
    expect(Number(loaded.technicalScore)).toBe(82);
  });
});

function itemInput(input: {
  siteId: string;
  executionId: string | null;
  kind: 'proposal' | 'alert' | 'report';
  proposalType: string;
  title: string;
  externalRef: string;
  expiresAt?: Date | null;
  payload?: Record<string, unknown>;
}) {
  return {
    customerId: '42',
    clientId: null,
    projectId: null,
    siteId: input.siteId,
    proposalType: input.proposalType,
    workflowCode: 'WF03',
    severity: input.kind === 'alert' ? 'high' : 'medium',
    title: input.title,
    summary: input.title,
    payload: input.payload ?? {},
    evidence: {},
    expiresAt: input.expiresAt === undefined ? new Date(Date.now() + 48 * 3600_000) : input.expiresAt,
    kind: input.kind,
    runId: input.executionId,
    executionId: input.executionId,
    parentItemId: null,
    externalRef: input.externalRef,
    nodeKey: 'approval_1',
  };
}

function executionRow(id: string, siteId: string) {
  return {
    id,
    workflow_id: 'wf',
    client_id: null,
    customer_id: null,
    project_id: null,
    entity_type: null,
    entity_id: null,
    status: 'running',
    idempotency_key: null,
    current_node_key: 'keywords',
    context_json: { site_id: siteId },
    error_message: null,
  };
}
