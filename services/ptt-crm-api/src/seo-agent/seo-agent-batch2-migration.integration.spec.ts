import { readFileSync } from 'fs';
import { join } from 'path';

const SQL_ROOT = join(__dirname, '../../../../deploy/sql');
const PRECHECK = readFileSync(join(SQL_ROOT, 'seo-agent-batch2-precheck.sql'), 'utf8');
const FORWARD = readFileSync(join(SQL_ROOT, 'seo-agent-batch2.sql'), 'utf8');
const ROLLBACK = readFileSync(join(SQL_ROOT, 'seo-agent-batch2-rollback.sql'), 'utf8');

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
  return sql
    .split(/;\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part.replace(/--[^\n]*/g, '').trim().length > 0);
}

describe('seo-agent batch2 precheck is read-only', () => {
  it('contains only SELECT statements', () => {
    const executable = PRECHECK.replace(/--[^\n]*/g, '');
    expect(executable).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i);
    const body = statements(PRECHECK).map((part) => part.replace(/--[^\n]*/g, '').trim());
    expect(body.length).toBeGreaterThan(0);
    for (const part of body) expect(part.toUpperCase()).toContain('SELECT');
  });
});

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

(pgliteReady ? describe : describe.skip)('seo-agent batch2 project-name index', () => {
  async function database() {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(PREREQ);
    await pg.exec(readFileSync(join(SQL_ROOT, 'automation-engine-w1.sql'), 'utf8'));
    await pg.exec(readFileSync(join(SQL_ROOT, 'seo-agent.sql'), 'utf8'));
    return {
      exec: (sql: string) => pg.exec(sql),
      close: () => pg.close(),
      query: async (text: string) => {
        const result = await pg.query<Record<string, unknown>>(text);
        return { rows: result.rows };
      },
    };
  }

  async function precheck(pg: { query: (text: string) => Promise<{ rows: Array<Record<string, unknown>> }> }) {
    const results = [];
    for (const statement of statements(PRECHECK)) {
      results.push(await pg.query(statement));
    }
    return results;
  }

  async function indexName(pg: { query: (text: string) => Promise<{ rows: Array<Record<string, unknown>> }> }) {
    const result = await pg.query(`SELECT to_regclass('seo_aeo.uq_seo_projects_customer_name')::text AS reg`);
    return result.rows[0]?.reg ?? null;
  }

  it('runs the precheck when seo_projects is missing and skips the index', async () => {
    const pg = await database();
    const results = await precheck(pg);
    expect(results[1].rows[0].duplicate_project_names).toBeNull();
    await pg.exec(FORWARD);
    expect(await indexName(pg)).toBeNull();
    await pg.exec(FORWARD);
    expect(await indexName(pg)).toBeNull();
    const sites = await pg.query(`SELECT to_regclass('public.seo_agent_sites')::text AS reg`);
    expect(sites.rows[0].reg).toBe('seo_agent_sites');
    await pg.close();
  }, 60_000);

  it('aborts when duplicate project names exist and creates no index', async () => {
    const pg = await database();
    await pg.exec(`
      CREATE SCHEMA seo_aeo;
      CREATE TABLE seo_aeo.seo_projects (
        id SERIAL PRIMARY KEY,
        customer_id INT NOT NULL,
        name TEXT NOT NULL
      );
      INSERT INTO seo_aeo.seo_projects (customer_id, name) VALUES (42, 'Spa'), (42, 'spa');
    `);
    const listed = await precheck(pg);
    const xml = String(listed[1].rows[0].duplicate_project_names);
    expect(xml).toContain('42');
    expect(xml).toContain('Spa');
    expect(xml).toContain('spa');
    await expect(pg.exec(FORWARD)).rejects.toThrow(/duplicate \(customer_id, lower\(name\)\)/);
    await pg.exec('ROLLBACK');
    expect(await indexName(pg)).toBeNull();
    const left = await pg.query(`SELECT COUNT(*)::int AS n FROM seo_aeo.seo_projects`);
    expect(left.rows[0].n).toBe(2);
    const sites = await pg.query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites`);
    expect(sites.rows[0].n).toBe(0);
    await pg.close();
  }, 60_000);

  it('creates the index once, drops it on rollback, and creates it again', async () => {
    const pg = await database();
    await pg.exec(`
      CREATE SCHEMA seo_aeo;
      CREATE TABLE seo_aeo.seo_projects (
        id SERIAL PRIMARY KEY,
        customer_id INT NOT NULL,
        name TEXT NOT NULL
      );
      INSERT INTO seo_aeo.seo_projects (customer_id, name) VALUES (42, 'Spa'), (42, 'Clinic');
      INSERT INTO seo_agent_sites (customer_id, domain, base_url, project_name)
      VALUES (42, 'pttstore.com', 'https://pttstore.com', 'Spa');
    `);
    const listed = await precheck(pg);
    const xml = String(listed[1].rows[0].duplicate_project_names);
    expect(xml).not.toContain('<customer_id>');
    await pg.exec(FORWARD);
    expect(await indexName(pg)).toBe('seo_aeo.uq_seo_projects_customer_name');
    await pg.exec(FORWARD);
    expect(await indexName(pg)).toBe('seo_aeo.uq_seo_projects_customer_name');
    const beforeRollback = await pg.query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites`);
    await pg.exec(ROLLBACK);
    expect(await indexName(pg)).toBeNull();
    const afterRollback = await pg.query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites`);
    expect(afterRollback.rows[0].n).toBe(beforeRollback.rows[0].n);
    const pages = await pg.query(`SELECT to_regclass('public.seo_agent_pages')::text AS reg`);
    expect(pages.rows[0].reg).toBe('seo_agent_pages');
    await pg.exec(FORWARD);
    expect(await indexName(pg)).toBe('seo_aeo.uq_seo_projects_customer_name');
    await pg.close();
  }, 60_000);
});
