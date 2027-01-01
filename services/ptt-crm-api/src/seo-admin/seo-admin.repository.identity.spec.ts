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
  base_url TEXT,
  gsc_property TEXT,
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
  customer_id BIGINT,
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
  let repo: SeoAdminRepository & {
    updateClientSiteIdentity: (
      customerId: number,
      siteId: string,
      body: {
        project_name?: string;
        domain?: string;
        industry?: string;
        confirm_domain_change?: boolean;
      },
    ) => Promise<unknown>;
  };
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
    repo = new SeoAdminRepository({ databaseUrl: 'postgres://unused' } as AppConfigService) as typeof repo;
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
    expect(alpha?.customer_name).toContain('Site Alpha');
    expect(alpha?.customer_name).toContain('Blog Alpha');
    expect(beta?.domains).toEqual(['other.example']);
  });

  it('uses seo_projects and settings when the customer has no Agent website', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (22, 'Khach Beta');
      INSERT INTO seo_aeo.seo_projects (id, customer_id, name, status) VALUES (8, 22, 'Du an Beta', 'active');
      INSERT INTO seo_aeo.seo_client_settings (customer_id, domains_json, industry)
        VALUES (22, '["blog.shop.example"]'::jsonb, 'Spa');
    `);
    const hub = await repo.hubSummary({ days: 28 });
    expect(hub.clients).toHaveLength(1);
    expect(hub.clients[0].customer_name).toBe('Du an Beta');
    expect(hub.clients[0].domains).toEqual(['blog.shop.example']);
    expect(hub.clients[0].customer_company).toBe('Spa');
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

  it('keeps the Agent website domain on the hub when settings still store an older domain', async () => {
    await seedSharedDomainShape();
    await repo.upsertSettings(11, { domains: ['www.shop.example'], industry: 'Retail' });
    const hub = await repo.hubSummary({ customerId: 11, days: 28 });
    expect(hub.clients).toHaveLength(1);
    expect(hub.clients[0].domains).toEqual(['shop.example']);
    expect(hub.clients[0].customer_name).toBe('Site Alpha');
    const settings = await repo.getSettings(11);
    expect(settings.domains).toEqual(['shop.example']);
  });

  it('shows an Agent website edit on SEO clients and writes only that customer site', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha'), (22, 'Khach Beta');
      INSERT INTO seo_agent_sites (id, customer_id, project_name, domain, industry) VALUES
        ('11111111-1111-4111-8111-111111111111', 11, 'Site Alpha', 'shop.example', 'Retail'),
        ('22222222-2222-4222-8222-222222222222', 22, 'Site Alpha', 'shop.example', 'Spa');
      INSERT INTO seo_aeo.seo_client_settings (customer_id, domains_json, industry, integrations_json)
        VALUES (11, '["shop.example"]'::jsonb, 'Retail', '{"gsc":{"refresh_token_encrypted":"tok-keep","site_url":"https://shop.example/"}}'::jsonb);
    `);
    await query(
      `UPDATE seo_agent_sites SET project_name = $1, domain = $2, industry = $3 WHERE id = $4::uuid`,
      ['Site Alpha moi', 'edited.shop.example', 'Spa', '11111111-1111-4111-8111-111111111111'],
    );
    const afterAgent = await repo.getClientWorkspace(11);
    expect(afterAgent.client.customer_name).toBe('Site Alpha moi');
    expect(afterAgent.settings.domains).toEqual(['edited.shop.example']);
    expect(afterAgent.settings.industry).toBe('Spa');

    const site = (afterAgent as typeof afterAgent & { sites: Array<{ id: string; domain: string }> }).sites.find(
      (row) => row.domain === 'edited.shop.example',
    );
    expect(site?.id).toBe('11111111-1111-4111-8111-111111111111');
    await expect(
      repo.updateClientSiteIdentity(22, '11111111-1111-4111-8111-111111111111', {
        project_name: 'Khong duoc sua',
        domain: 'other.example',
        industry: 'Spa',
      }),
    ).rejects.toMatchObject({ status: 404 });

    await repo.updateClientSiteIdentity(11, '11111111-1111-4111-8111-111111111111', {
      project_name: 'Site Alpha sua',
      domain: 'https://www.shop.example/',
      industry: 'Retail',
      confirm_domain_change: true,
    });
    const afterClient = await repo.getClientWorkspace(11);
    expect(afterClient.client.customer_name).toBe('Site Alpha sua');
    expect(afterClient.settings.domains).toEqual(['shop.example']);
    expect(afterClient.settings.industry).toBe('Retail');
    const other = await repo.getClientWorkspace(22);
    expect(other.settings.domains).toEqual(['shop.example']);
    expect(other.settings.industry).toBe('Spa');
    const kept = await query(`SELECT integrations_json FROM seo_aeo.seo_client_settings WHERE customer_id = 11`);
    expect(JSON.stringify(kept.rows[0].integrations_json)).toContain('tok-keep');
    const sites = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites`);
    expect(sites.rows[0].n).toBe(2);
  });

  it('saving notes does not rewrite the Agent website', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha');
      INSERT INTO seo_agent_sites (id, customer_id, project_name, domain, base_url, industry)
        VALUES ('11111111-1111-4111-8111-111111111111', 11, 'Site Alpha', 'www.shop.example', 'https://www.shop.example/san-pham', 'Retail');
      INSERT INTO seo_aeo.seo_client_settings (customer_id, domains_json, industry, notes)
        VALUES (11, '["www.shop.example"]'::jsonb, 'Retail', '');
    `);
    await repo.upsertSettings(11, { notes: 'Ghi chu moi', markets: ['VN'], contract_tier: 'premium' });
    const site = await query(
      `SELECT project_name, domain, base_url, industry FROM seo_agent_sites WHERE id = $1::uuid`,
      ['11111111-1111-4111-8111-111111111111'],
    );
    expect(site.rows[0]).toMatchObject({
      project_name: 'Site Alpha',
      domain: 'www.shop.example',
      base_url: 'https://www.shop.example/san-pham',
      industry: 'Retail',
    });
    const settings = await query(`SELECT notes FROM seo_aeo.seo_client_settings WHERE customer_id = 11`);
    expect(settings.rows[0].notes).toBe('Ghi chu moi');
  });

  it('renaming a project keeps the stored www domain and base_url', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha');
      INSERT INTO seo_agent_sites (id, customer_id, project_name, domain, base_url, industry)
        VALUES ('11111111-1111-4111-8111-111111111111', 11, 'Site Alpha', 'www.shop.example', 'https://www.shop.example/san-pham', 'Retail');
    `);
    await repo.updateClientSiteIdentity(11, '11111111-1111-4111-8111-111111111111', {
      project_name: 'Site Alpha sua',
      domain: 'www.shop.example',
      industry: 'Retail',
    });
    const site = await query(
      `SELECT project_name, domain, base_url FROM seo_agent_sites WHERE id = $1::uuid`,
      ['11111111-1111-4111-8111-111111111111'],
    );
    expect(site.rows[0]).toMatchObject({
      project_name: 'Site Alpha sua',
      domain: 'www.shop.example',
      base_url: 'https://www.shop.example/san-pham',
    });
  });

  it('rejects an empty project name and leaves the website unchanged', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha');
      INSERT INTO seo_agent_sites (id, customer_id, project_name, domain, base_url, industry)
        VALUES ('11111111-1111-4111-8111-111111111111', 11, 'Site Alpha', 'www.shop.example', 'https://www.shop.example/san-pham', 'Retail');
    `);
    await expect(
      repo.updateClientSiteIdentity(11, '11111111-1111-4111-8111-111111111111', {
        project_name: '   ',
      }),
    ).rejects.toMatchObject({ status: 400 });
    const site = await query(`SELECT project_name, domain, base_url FROM seo_agent_sites WHERE customer_id = 11`);
    expect(site.rows[0]).toMatchObject({
      project_name: 'Site Alpha',
      domain: 'www.shop.example',
      base_url: 'https://www.shop.example/san-pham',
    });
  });

  it('warns before a domain change that would affect a GSC or GA4 connection', async () => {
    await execSql(`
      INSERT INTO crm_customers (id, name) VALUES (11, 'Khach Alpha');
      INSERT INTO seo_agent_sites (id, customer_id, project_name, domain, industry)
        VALUES ('11111111-1111-4111-8111-111111111111', 11, 'Site Alpha', 'shop.example', 'Retail');
      INSERT INTO seo_aeo.seo_client_settings (customer_id, domains_json, integrations_json)
        VALUES (11, '["shop.example"]'::jsonb, '{"ga4":{"refresh_token_encrypted":"ga4-keep","property_id":"123"}}'::jsonb);
    `);
    await expect(
      repo.updateClientSiteIdentity(11, '11111111-1111-4111-8111-111111111111', {
        domain: 'edited.shop.example',
      }),
    ).rejects.toMatchObject({ status: 409 });
    const unchanged = await query(`SELECT domain FROM seo_agent_sites WHERE customer_id = 11`);
    expect(unchanged.rows[0].domain).toBe('shop.example');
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
