import { AppConfigService } from '../config/app-config.service';
import { SeoAdminRepository } from './seo-admin.repository';

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

const SCHEMA_SQL = `
CREATE SCHEMA seo_aeo;
CREATE TABLE crm_customers (id BIGINT PRIMARY KEY, name TEXT NOT NULL, company TEXT);
CREATE TABLE seo_agent_sites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id BIGINT NOT NULL,
  project_id UUID,
  project_name TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL,
  industry TEXT,
  market_code TEXT NOT NULL DEFAULT 'VN',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  seo_project_id BIGINT
);
CREATE TABLE seo_aeo.seo_client_settings (
  customer_id BIGINT PRIMARY KEY,
  domains_json JSONB NOT NULL DEFAULT '[]',
  markets_json JSONB NOT NULL DEFAULT '[]',
  languages_json JSONB NOT NULL DEFAULT '["vi"]',
  industry TEXT NOT NULL DEFAULT '',
  brand_guidelines_json JSONB NOT NULL DEFAULT '{}',
  seo_guidelines_json JSONB NOT NULL DEFAULT '{}',
  aeo_guidelines_json JSONB NOT NULL DEFAULT '{}',
  contract_tier TEXT NOT NULL DEFAULT 'standard',
  notes TEXT NOT NULL DEFAULT '',
  integrations_json JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ
);
CREATE TABLE seo_aeo.seo_projects (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE seo_aeo.seo_questions (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE seo_aeo.seo_ai_mentions (
  id BIGSERIAL PRIMARY KEY,
  question_id BIGINT NOT NULL,
  brand_visible BOOLEAN
);
CREATE TABLE seo_aeo.seo_technical_issues (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  url TEXT,
  issue_type TEXT,
  severity TEXT,
  status TEXT
);
CREATE TABLE seo_aeo.seo_content (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  workflow_status TEXT NOT NULL DEFAULT 'draft',
  due_date DATE
);
CREATE TABLE seo_aeo.seo_initiatives (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned'
);
CREATE TABLE seo_aeo.seo_alerts (
  id BIGSERIAL PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open'
);
CREATE TABLE seo_aeo.seo_sync_runs (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  source TEXT,
  status TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  rows_imported INT DEFAULT 0,
  error_message TEXT
);
CREATE TABLE seo_aeo.seo_gsc_daily_stats (
  customer_id BIGINT NOT NULL,
  stat_date DATE NOT NULL,
  clicks INT NOT NULL DEFAULT 0,
  impressions INT NOT NULL DEFAULT 0
);
`;

(pgliteReady ? describe : describe.skip)('SEO clients identity from Agent sites', () => {
  let repo: SeoAdminRepository;
  let query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  let execSql: (sql: string) => Promise<unknown>;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(SCHEMA_SQL);
    query = async (text, values) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows };
    };
    execSql = (sql) => pg.exec(sql);
    repo = new SeoAdminRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor({ query });
  }, 60_000);

  beforeEach(async () => {
    await execSql(`
      DELETE FROM seo_agent_sites;
      DELETE FROM seo_aeo.seo_client_settings;
      DELETE FROM seo_aeo.seo_projects;
      DELETE FROM crm_customers;
    `);
  });

  async function seedSharedDomainShape() {
    await execSql(`
      INSERT INTO crm_customers (id, name, company) VALUES
        (11, 'Khach Alpha', ''),
        (22, 'Khach Beta', '');
      INSERT INTO seo_aeo.seo_projects (id, customer_id, name, status) VALUES
        (3, 11, 'Site Alpha', 'active'),
        (8, 22, 'Du an Beta', 'active');
      INSERT INTO seo_agent_sites (customer_id, project_name, domain, industry, seo_project_id) VALUES
        (11, 'Site Alpha', 'shop.example', '', 3),
        (22, 'Site Alpha', 'shop.example', 'Spa', 3);
    `);
  }

  it('lists Agent project names and domains when seo_client_settings is empty', async () => {
    await seedSharedDomainShape();
    const hub = await repo.hubSummary({ days: 28 });
    const byId = Object.fromEntries(hub.clients.map((row) => [row.customer_id, row]));
    expect(hub.clients.map((row) => row.customer_id)).toEqual([11, 22]);
    expect(byId[11].customer_name).toBe('Site Alpha');
    expect(byId[11].domains).toEqual(['shop.example']);
    expect(byId[11].customer_name).not.toBe('SEO Client #11');
    expect(byId[22].customer_name).toBe('Site Alpha');
    expect(byId[22].domains).toEqual(['shop.example']);
    expect(byId[22].customer_company).toBe('Spa');
    expect(byId[11].settings_ok).toBe(true);
    expect(byId[22].settings_ok).toBe(true);
    expect(hub.summary.settings_missing).toBe(0);
    expect(byId[11].health_score).toBeGreaterThan(byId[11].health_score - 1);
    expect(byId[11].health_score).toBeGreaterThanOrEqual(65);
  });

  it('does not mix customer 22 with customer 11 even when seo_project_id collides', async () => {
    await seedSharedDomainShape();
    const hub = await repo.hubSummary({ days: 28 });
    const beta = hub.clients.find((row) => row.customer_id === 22);
    expect(beta?.customer_company).toBe('Spa');
    expect(beta?.domains).toEqual(['shop.example']);
    const workspace = await repo.getClientWorkspace(22);
    expect(workspace.client.customer_id).toBe(22);
    expect(workspace.settings.domains).toEqual(['shop.example']);
    expect(workspace.settings.industry).toBe('Spa');
    expect(workspace.client.customer_name).not.toMatch(/SEO Client #/);
  });

  it('lists every website for one customer without leaking another customer domain', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha'), (22, 'Khach Beta');
      INSERT INTO seo_agent_sites (customer_id, project_name, domain) VALUES
        (11, 'Site Alpha', 'shop.example'),
        (11, 'Blog Alpha', 'blog.shop.example'),
        (22, 'Other', 'other.example');
    `);
    const hub = await repo.hubSummary({ days: 28 });
    const alpha = hub.clients.find((row) => row.customer_id === 11);
    const beta = hub.clients.find((row) => row.customer_id === 22);
    expect(alpha?.domains.slice().sort()).toEqual(['blog.shop.example', 'shop.example']);
    expect(alpha?.domains).not.toContain('other.example');
    expect(beta?.domains).toEqual(['other.example']);
  });

  it('includes a newly created Agent website that has no settings or seo_projects row', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (9, 'Khách mới');
      INSERT INTO seo_agent_sites (customer_id, project_name, domain, industry)
        VALUES (9, 'Site mới', 'new.example', 'Spa');
    `);
    const hub = await repo.hubSummary({ days: 28 });
    expect(hub.clients).toHaveLength(1);
    expect(hub.clients[0]).toMatchObject({
      customer_id: 9,
      customer_name: 'Site mới',
      domains: ['new.example'],
      customer_company: 'Spa',
      settings_ok: true,
    });
    const workspace = await repo.getClientWorkspace(9);
    expect(workspace.settings.domains).toEqual(['new.example']);
    expect(workspace.settings.industry).toBe('Spa');
  });

  it('shows an edited settings domain on the hub and workspace', async () => {
    await seedSharedDomainShape();
    await repo.upsertSettings(11, { domains: ['www.shop.example'], industry: 'Retail' });
    const hub = await repo.hubSummary({ customerId: 11, days: 28 });
    expect(hub.clients).toHaveLength(1);
    expect(hub.clients[0].domains).toEqual(['www.shop.example']);
    expect(hub.clients[0].customer_company).toBe('Retail');
    expect(hub.clients[0].customer_name).toBe('Site Alpha');
    const settings = await repo.getSettings(11);
    expect(settings.domains).toEqual(['www.shop.example']);
    expect(settings.industry).toBe('Retail');
  });

  it('uses the CRM customer name when Agent and project names are blank', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha');
      INSERT INTO seo_aeo.seo_projects (id, customer_id, name, status) VALUES (3, 11, '', 'active');
      INSERT INTO seo_agent_sites (customer_id, project_name, domain) VALUES (11, '', 'shop.example');
    `);
    const hub = await repo.hubSummary({ days: 28 });
    expect(hub.clients[0].customer_name).toBe('Khach Alpha');
    expect(hub.clients[0].domains).toEqual(['shop.example']);
  });
});
