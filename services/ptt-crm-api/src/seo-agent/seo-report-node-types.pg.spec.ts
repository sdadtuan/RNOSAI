import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Pool } from 'pg';
import { SeoAgentRepository } from './seo-agent.repository';
import { findSeoTemplate, instantiateSeoTemplate } from './seo-templates';

const DB_URL = (process.env.SEO_REPORT_TEST_DATABASE_URL ?? '').trim();
function dbNameLooksSafe(value: string): boolean {
  try {
    return /test/i.test(new URL(value).pathname);
  } catch {
    return false;
  }
}
const SAFE = DB_URL !== '' && dbNameLooksSafe(DB_URL);
const describeDb = SAFE ? describe : describe.skip;
const SQL = path.resolve(__dirname, '../../../../deploy/sql');
const TEMPLATES = ['WF16', 'WF17', 'WF18', 'WF20', 'WF21'] as const;
const NEW_TYPES = ['seo_index_coverage', 'seo_competitor_links', 'seo_trends', 'seo_ai_overview_check', 'seo_gsc_ai_pull'];

describeDb('SEO report node type CHECK', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS crm_customers (id BIGINT PRIMARY KEY, name TEXT);
      CREATE TABLE IF NOT EXISTS clients (id UUID PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS automation_workflows (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id UUID,
        name VARCHAR(255) NOT NULL,
        trigger_type VARCHAR(32) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'draft',
        version INT NOT NULL DEFAULT 1,
        definition_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_by VARCHAR(120),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        customer_id BIGINT,
        project_id UUID
      );
      CREATE TABLE IF NOT EXISTS automation_workflow_nodes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workflow_id UUID NOT NULL REFERENCES automation_workflows (id) ON DELETE CASCADE,
        node_key VARCHAR(64) NOT NULL,
        node_type VARCHAR(32) NOT NULL,
        config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        next_node_key VARCHAR(64),
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (workflow_id, node_key)
      );
    `);
    await pool.query(`
      ALTER TABLE automation_workflow_nodes DROP CONSTRAINT IF EXISTS automation_workflow_nodes_node_type_check;
      ALTER TABLE automation_workflow_nodes
        ADD CONSTRAINT automation_workflow_nodes_node_type_check
        CHECK (node_type IN (
          'trigger', 'condition', 'delay', 'assign_task', 'send_message',
          'update_field', 'create_opportunity', 'create_ticket',
          'ai_score', 'ai_summarize', 'webhook', 'approval',
          'seo_site_crawl', 'seo_pagespeed', 'seo_gsc_pull', 'seo_geo_visibility',
          'seo_onpage_audit', 'seo_geo_onsite', 'seo_keyword_research', 'seo_content_brief',
          'seo_schema_proposal', 'seo_internal_links', 'seo_rank_tracking', 'seo_weekly_report'
        ));
    `);
    await pool.query(`INSERT INTO crm_customers (id, name) VALUES (5, 'Khách mẫu') ON CONFLICT (id) DO NOTHING`);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DROP TABLE IF EXISTS automation_workflow_nodes, automation_workflows, clients, crm_customers CASCADE`);
    await pool.end();
  });

  it('widens the CHECK, rolls back only when the new types are unused, and instantiates the report workflows', async () => {
    const who = await pool.query(
      `SELECT current_user, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname = current_user`,
    );
    expect(who.rows[0]).toEqual({
      current_user: 'seo_gd3_tester',
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });

    apply('seo-report-node-types.sql');
    apply('seo-report-node-types.sql');
    expect(await checkAllows('seo_gsc_ai_pull')).toBe(true);
    apply('seo-report-node-types-rollback.sql');
    expect(await checkAllows('seo_gsc_ai_pull')).toBe(false);
    apply('seo-report-node-types-rollback.sql');
    expect(await checkAllows('seo_rank_tracking')).toBe(true);
    apply('seo-report-node-types.sql');
    expect(await checkAllows('seo_index_coverage')).toBe(true);

    const repo = new SeoAgentRepository({ databaseUrl: DB_URL } as never);
    for (const code of TEMPLATES) {
      const template = findSeoTemplate(code);
      if (!template) throw new Error(`missing ${code}`);
      const workflow = instantiateSeoTemplate(template, {
        customerId: '5',
        customerName: 'Khách mẫu',
        projectId: null,
        clientId: null,
        siteId: `site-${code}`,
      });
      const id = await repo.insertDraftWorkflow(workflow, '5', null, null, 'tester');
      const nodes = await pool.query(
        `SELECT node_type FROM automation_workflow_nodes WHERE workflow_id = $1::uuid ORDER BY sort_order`,
        [id],
      );
      expect(nodes.rows.some((row) => NEW_TYPES.includes(String(row.node_type)))).toBe(true);
    }
    await repo.onModuleDestroy();

    const notice = apply('seo-report-node-types-rollback.sql');
    expect(notice).toMatch(/rollback skipped/);
    expect(await checkAllows('seo_ai_overview_check')).toBe(true);

    await pool.query(`DELETE FROM automation_workflows`);
    apply('seo-report-node-types-rollback.sql');
    expect(await checkAllows('seo_trends')).toBe(false);
    const blocked = await pool.query(
      `INSERT INTO automation_workflows (name, trigger_type, status, customer_id)
       VALUES ('blocked', 'manual', 'draft', 5) RETURNING id::text`,
    );
    for (const nodeType of NEW_TYPES) {
      await expect(pool.query(
        `INSERT INTO automation_workflow_nodes (workflow_id, node_key, node_type)
         VALUES ($1::uuid, 'n1', $2)`,
        [blocked.rows[0].id, nodeType],
      )).rejects.toMatchObject({ code: '23514' });
    }
    await pool.query(`DELETE FROM automation_workflows`);

    apply('seo-report-node-types.sql');
    const workflow = await pool.query(
      `INSERT INTO automation_workflows (name, trigger_type, status, customer_id)
       VALUES ('probe', 'manual', 'draft', 5) RETURNING id::text`,
    );
    for (const nodeType of NEW_TYPES) {
      await pool.query(
        `INSERT INTO automation_workflow_nodes (workflow_id, node_key, node_type)
         VALUES ($1::uuid, $2, $3)`,
        [workflow.rows[0].id, nodeType, nodeType],
      );
    }
    const kept = apply('seo-report-node-types-rollback.sql');
    expect(kept).toMatch(/rollback skipped/);
    expect(await checkAllows('seo_competitor_links')).toBe(true);
  });
});

function apply(file: string): string {
  const ran = spawnSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-f', path.join(SQL, file)], {
    encoding: 'utf8',
    env: process.env,
  });
  if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || `psql failed for ${file}`);
  return `${ran.stdout}\n${ran.stderr}`;
}

async function checkAllows(nodeType: string): Promise<boolean> {
  const pool = new Pool({ connectionString: DB_URL });
  try {
    const row = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conname = 'automation_workflow_nodes_node_type_check'`,
    );
    return String(row.rows[0]?.def ?? '').includes(`'${nodeType}'`);
  } finally {
    await pool.end();
  }
}
