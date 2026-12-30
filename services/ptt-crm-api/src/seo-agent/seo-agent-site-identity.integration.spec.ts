import { AppConfigService } from '../config/app-config.service';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoImportBundle } from './seo-excel';

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');
const CLIENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE = '11111111-1111-4111-8111-111111111111';

function bundle(over: Partial<SeoImportBundle> = {}): SeoImportBundle {
  return {
    customerId: '11',
    customerName: 'Khach Alpha',
    clientId: CLIENT,
    projectId: null,
    projectName: 'Site Alpha',
    domain: 'shop.example',
    baseUrl: 'https://shop.example',
    sitemapUrl: null,
    gscProperty: null,
    industry: 'Retail',
    language: 'vi',
    market: 'VN',
    competitors: [],
    seeds: [],
    brandNames: ['Alpha'],
    entity: {
      orgType: 'Organization',
      legalName: 'Alpha',
      alternateNames: [],
      logoUrl: null,
      sameAs: [],
      addressCountry: 'VN',
      faq: [],
      faqPageUrl: null,
    },
    tracked: [],
    prompts: [],
    workflows: [],
    siteId: SITE,
    ...over,
  };
}

(pgliteReady ? describe : describe.skip)('SEO Agent site identity update', () => {
  let repo: SeoAgentRepository;
  let query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(`
      CREATE TABLE seo_agent_sites (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        project_name TEXT NOT NULL DEFAULT '',
        domain TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        sitemap_url TEXT,
        gsc_property TEXT,
        industry TEXT,
        language_code TEXT NOT NULL DEFAULT 'vi',
        market_code TEXT NOT NULL DEFAULT 'VN',
        brand_names TEXT[] NOT NULL DEFAULT '{}',
        brand_domains TEXT[] NOT NULL DEFAULT '{}',
        competitors JSONB NOT NULL DEFAULT '[]',
        url_pattern TEXT,
        receive_channel TEXT,
        seo_project_id BIGINT,
        UNIQUE (customer_id, domain)
      );
      CREATE TABLE seo_agent_seed_keywords (
        site_id UUID NOT NULL,
        industry TEXT,
        keyword TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        UNIQUE (site_id, keyword)
      );
      CREATE TABLE seo_agent_entity_profiles (
        site_id UUID NOT NULL UNIQUE,
        org_type TEXT NOT NULL DEFAULT 'Organization',
        legal_name TEXT,
        alternate_names TEXT[] NOT NULL DEFAULT '{}',
        logo_url TEXT,
        same_as TEXT[] NOT NULL DEFAULT '{}',
        faq JSONB NOT NULL DEFAULT '[]',
        faq_page_url TEXT,
        address_country TEXT NOT NULL DEFAULT 'VN',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE seo_agent_rank_keywords (
        site_id UUID NOT NULL,
        keyword TEXT NOT NULL,
        target_url TEXT,
        location_code INT NOT NULL DEFAULT 2704,
        language_code TEXT NOT NULL DEFAULT 'vi',
        device TEXT NOT NULL DEFAULT 'desktop',
        depth INT NOT NULL DEFAULT 30,
        priority INT NOT NULL DEFAULT 2,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        UNIQUE (site_id, keyword, location_code, language_code, device)
      );
      CREATE TABLE seo_agent_geo_prompts (
        site_id UUID NOT NULL,
        industry TEXT,
        intent TEXT,
        prompt_text TEXT NOT NULL,
        priority INT NOT NULL DEFAULT 2,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        UNIQUE (site_id, prompt_text)
      );
      CREATE SCHEMA seo_aeo;
      CREATE TABLE seo_aeo.seo_client_settings (
        customer_id BIGINT PRIMARY KEY,
        integrations_json JSONB NOT NULL DEFAULT '{}'
      );
      INSERT INTO seo_agent_sites (id, customer_id, client_id, project_id, project_name, domain, base_url, industry)
        VALUES ('${SITE}', 11, '${CLIENT}', '${SITE}', 'Site Alpha', 'shop.example', 'https://shop.example', 'Retail');
    `);
    const run = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    query = run;
    const executor = { query: run, connect: async () => ({ query: run, release() {} }) };
    repo = new SeoAgentRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor(executor as never);
  }, 60_000);

  it('updates the existing Agent website in place and does not create another site', async () => {
    const saved = await repo.saveOnboarding(
      bundle({
        projectName: 'Site Alpha moi',
        domain: 'edited.shop.example',
        baseUrl: 'https://edited.shop.example',
        industry: 'Spa',
        confirmDomainChange: true,
      }),
      [],
      'staff@example.test',
    );
    expect(saved.siteId).toBe(SITE);
    const rows = await query(`SELECT id::text AS id, project_name, domain, industry FROM seo_agent_sites`);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      id: SITE,
      project_name: 'Site Alpha moi',
      domain: 'edited.shop.example',
      industry: 'Spa',
    });
  });

  it('does not update a website that belongs to another customer', async () => {
    await expect(
      repo.saveOnboarding(bundle({ customerId: '22', projectName: 'Khong duoc sua' }), [], null),
    ).rejects.toMatchObject({ status: 400 });
    const row = await query(`SELECT project_name, customer_id FROM seo_agent_sites WHERE id = $1::uuid`, [SITE]);
    expect(String(row.rows[0].project_name)).not.toBe('Khong duoc sua');
    expect(Number(row.rows[0].customer_id)).toBe(11);
  });
});
