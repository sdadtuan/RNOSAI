import { readFileSync } from 'fs';
import { join } from 'path';
import { AppConfigService } from '../config/app-config.service';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoAgentService } from './seo-agent.service';
import { SeoImportBundle } from './seo-excel';
import { instantiateSeoTemplate, findSeoTemplate } from './seo-templates';

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');
const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function bundle(domain: string, pattern: string | null, prompts: SeoImportBundle['prompts']): SeoImportBundle {
  return {
    customerId: '42',
    customerName: 'PTT Store',
    clientId: CLIENT,
    projectId: null,
    projectName: 'PTT Store',
    domain,
    baseUrl: `https://${domain.replace(/^https?:\/\//, '')}`,
    sitemapUrl: null,
    gscProperty: null,
    industry: 'spa',
    urlPattern: pattern,
    language: 'vi',
    market: 'VN',
    competitors: [],
    seeds: [],
    brandNames: ['PTT'],
    entity: {
      orgType: 'Organization',
      legalName: 'PTT',
      alternateNames: [],
      logoUrl: null,
      sameAs: [],
      addressCountry: 'VN',
      faq: [],
      faqPageUrl: null,
    },
    tracked: [],
    prompts,
    workflows: ['WF02'],
  };
}

(pgliteReady ? describe : describe.skip)('onboarding site, prompts, and test run', () => {
  let repo: SeoAgentRepository;
  let service: SeoAgentService;
  let query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  let execSql: (sql: string) => Promise<unknown>;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(`
      CREATE TABLE crm_customers (id BIGINT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO crm_customers (id, name) VALUES (42, 'PTT Store');
      CREATE TABLE clients (
        id UUID PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT NOT NULL
      );
      INSERT INTO clients (id, code, name) VALUES ('${CLIENT}', 'ptt', 'PTT Store');
      CREATE TABLE seo_agent_sites (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        project_name TEXT NOT NULL DEFAULT '',
        domain TEXT NOT NULL,
        base_url TEXT NOT NULL,
        sitemap_url TEXT,
        gsc_property TEXT,
        industry TEXT,
        language_code TEXT NOT NULL DEFAULT 'vi',
        market_code TEXT NOT NULL DEFAULT 'VN',
        brand_names TEXT[] NOT NULL DEFAULT '{}',
        brand_domains TEXT[] NOT NULL DEFAULT '{}',
        competitors JSONB NOT NULL DEFAULT '[]',
        owner_authorized BOOLEAN NOT NULL DEFAULT FALSE,
        max_urls INT NOT NULL DEFAULT 500,
        sitemap_hosts TEXT[] NOT NULL DEFAULT '{}',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (customer_id, domain)
      );
      CREATE TABLE seo_agent_seed_keywords (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        site_id UUID NOT NULL,
        industry TEXT,
        keyword TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        UNIQUE (site_id, keyword)
      );
      CREATE TABLE seo_agent_entity_profiles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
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
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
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
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        site_id UUID NOT NULL,
        industry TEXT,
        intent TEXT,
        prompt_text TEXT NOT NULL,
        priority INT NOT NULL DEFAULT 2,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        UNIQUE (site_id, prompt_text)
      );
      CREATE TABLE automation_workflows (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT,
        trigger_type TEXT,
        status TEXT,
        definition_json JSONB,
        created_by TEXT,
        customer_id BIGINT,
        project_id UUID,
        client_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE automation_workflow_nodes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workflow_id UUID,
        node_key TEXT,
        node_type TEXT,
        config_json JSONB,
        next_node_key TEXT,
        sort_order INT
      );
      CREATE TABLE automation_budget_caps (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL,
        daily_cap_usd NUMERIC,
        monthly_cap_usd NUMERIC,
        active BOOLEAN NOT NULL DEFAULT TRUE
      );
    `);
    const migration = readFileSync(join(__dirname, '../../../../deploy/sql/seo-agent-batch2.sql'), 'utf8');
    await pg.exec(migration);
    const run = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    query = run;
    execSql = (sql) => pg.exec(sql);
    const executor = { query: run, connect: async () => ({ query: run, release() {} }) };
    repo = new SeoAgentRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor(executor as never);
    service = new SeoAgentService(repo);
  }, 60_000);

  const scope = { restricted: false, allowedClientIds: [] };

  it('creates one site per client and domain and stamps that id on the workflow', async () => {
    const template = findSeoTemplate('WF02');
    if (!template) throw new Error('missing WF02');
    const first = instantiateSeoTemplate(template, {
      customerId: '42',
      customerName: 'PTT Store',
      projectId: null,
      clientId: CLIENT,
      siteId: null,
    });
    const saved = await repo.saveOnboarding(
      bundle('https://PTTStore.com/', '/san-pham/{slug}', [{ industry: 'spa', intent: 'compare', promptText: 'Spa nào gần đây?', priority: 1 }]),
      [first],
      'ceo@example.test',
    );
    const again = instantiateSeoTemplate(template, {
      customerId: '42',
      customerName: 'PTT Store',
      projectId: null,
      clientId: CLIENT,
      siteId: null,
    });
    const second = await repo.saveOnboarding(bundle('pttstore.com', null, []), [again], 'ceo@example.test');
    expect(second.siteId).toBe(saved.siteId);
    expect(second.projectId).toBe(saved.siteId);
    const sites = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites`);
    expect(Number(sites.rows[0].n)).toBe(1);
    const row = await query(`SELECT id::text, project_id::text, domain, url_pattern FROM seo_agent_sites`);
    expect(row.rows[0]).toMatchObject({ id: saved.siteId, project_id: saved.siteId, domain: 'pttstore.com', url_pattern: '/san-pham/{slug}' });
    const definition = await query(`SELECT definition_json->>'site_id' AS site_id FROM automation_workflows`);
    expect(definition.rows.every((item) => item.site_id === saved.siteId)).toBe(true);
    const workflowCount = await query(`SELECT COUNT(*)::int AS n FROM automation_workflows WHERE status <> 'archived'`);
    expect(Number(workflowCount.rows[0].n)).toBe(1);
    expect(second.workflowIds).toEqual(saved.workflowIds);
    const node = await query(`SELECT config_json->>'site_id' AS site_id FROM automation_workflow_nodes WHERE node_key = 'work_1'`);
    expect(node.rows[0].site_id).toBe(saved.siteId);
    const clients = await query(`SELECT COUNT(*)::int AS n FROM clients`);
    expect(Number(clients.rows[0].n)).toBe(1);
  });

  it('stores, edits, and deletes GEO prompts on that site', async () => {
    const site = await query(`SELECT id::text FROM seo_agent_sites`);
    const siteId = String(site.rows[0].id);
    const listed = await repo.listPrompts(siteId);
    expect(listed.map((row) => row.prompt_text)).toContain('Spa nào gần đây?');
    const id = String(listed[0].id);
    expect(await repo.updatePrompt(siteId, id, { promptText: 'Spa nào uy tín?', industry: 'spa', intent: 'compare', priority: 2 })).toBe(true);
    const edited = await repo.listPrompts(siteId);
    expect(edited.map((row) => row.prompt_text)).toEqual(['Spa nào uy tín?']);
    expect(await repo.deletePrompt(siteId, id)).toBe(true);
    expect(await repo.listPrompts(siteId)).toEqual([]);
  });

  it('records a dry run, a budget hold, and a disabled worker without calling a provider', async () => {
    const site = await query(`SELECT id::text FROM seo_agent_sites`);
    const siteId = String(site.rows[0].id);
    const previous = process.env.AUTOMATION_WORKER_ENABLED;
    process.env.AUTOMATION_WORKER_ENABLED = 'true';
    const pagespeed = await service.testRun(siteId, 'WF02', scope, 'ceo@example.test');
    expect(pagespeed?.status).toBe('dry_run');
    const paid = await service.testRun(siteId, 'WF03', scope, 'ceo@example.test');
    expect(paid?.status).toBe('waiting_budget');
    await query(
      `INSERT INTO automation_budget_caps (scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active)
       VALUES ('global', '', 'openai', 5, 20, TRUE), ('customer', '42', 'openai', 2, 10, TRUE)`,
    );
    const allowed = await service.testRun(siteId, 'WF03', scope, 'ceo@example.test');
    expect(allowed?.status).toBe('dry_run');
    process.env.AUTOMATION_WORKER_ENABLED = 'false';
    const held = await service.testRun(siteId, 'WF02', scope, 'ceo@example.test');
    expect(held?.status).toBe('worker_disabled');
    expect(held?.message).toContain('không xếp hàng');
    const runs = await repo.listTestRuns(siteId);
    expect(runs.map((row) => row.status)).toEqual(['worker_disabled', 'dry_run', 'waiting_budget', 'dry_run']);
    if (previous === undefined) delete process.env.AUTOMATION_WORKER_ENABLED;
    else process.env.AUTOMATION_WORKER_ENABLED = previous;
  });

  it('keeps a supplied project id and rejects a second client on the same customer domain', async () => {
    const project = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const otherClient = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await query(`INSERT INTO clients (id, code, name) VALUES ('${otherClient}', 'shop', 'Shop')`);
    const linked = await repo.saveOnboarding(
      { ...bundle('shop.pttstore.com', null, []), projectId: project, workflows: [] },
      [],
      'ceo@example.test',
    );
    expect(linked.projectId).toBe(project);
    expect(linked.siteId).not.toBe(project);
    const again = await repo.saveOnboarding(
      { ...bundle('shop.pttstore.com', null, []), projectId: null, workflows: [] },
      [],
      'ceo@example.test',
    );
    expect(again.siteId).toBe(linked.siteId);
    expect(again.projectId).toBe(project);
    await expect(repo.saveOnboarding(
      { ...bundle('pttstore.com', null, []), clientId: otherClient, workflows: [] },
      [],
      'ceo@example.test',
    )).rejects.toMatchObject({ status: 409 });
  });

  it('shows scoped staff only customers already tied to their clients', async () => {
    await query(`INSERT INTO crm_customers (id, name) VALUES (99, 'Khách khác')`);
    const all = await repo.searchCustomers('', null);
    expect(all.map((row) => row.id).sort()).toEqual(['42', '99']);
    const scoped = await repo.searchCustomers('PTT', [CLIENT]);
    expect(scoped.map((row) => row.id)).toEqual(['42']);
    expect(await repo.searchCustomers('', [CLIENT])).toEqual([{ id: '42', name: 'PTT Store', code: null }]);
  });

  it('rejects a bad site id, a duplicate prompt, and a scoped caller', async () => {
    const site = await query(`SELECT id::text FROM seo_agent_sites WHERE domain = 'pttstore.com'`);
    const siteId = String(site.rows[0].id);
    const denied = { restricted: true, allowedClientIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'] };
    await expect(service.listPrompts('not-a-uuid', scope)).rejects.toMatchObject({ status: 400 });
    await expect(service.listPrompts(siteId, denied)).rejects.toMatchObject({ status: 403 });
    await expect(service.savePrompt(siteId, denied, { promptText: 'Ngoài phạm vi', industry: null, intent: null, priority: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(service.testRun(siteId, 'WF02', denied, 'sales@example.test')).rejects.toMatchObject({ status: 403 });
    await service.savePrompt(siteId, scope, { promptText: 'Một prompt duy nhất', industry: 'spa', intent: null, priority: 1 });
    await expect(service.savePrompt(siteId, scope, { promptText: 'Một prompt duy nhất', industry: 'spa', intent: null, priority: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it('saves a draft without workflows and writes a cap only for an approver', async () => {
    await query(`ALTER TABLE automation_budget_caps ADD COLUMN IF NOT EXISTS updated_by TEXT`);
    await query(`ALTER TABLE automation_budget_caps ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_caps_test ON automation_budget_caps (scope, scope_id, provider)`);
    const draft = { ...bundle('draft.pttstore.com', null, []), instantiateWorkflows: false as const, workflows: ['WF02'] };
    const saved = await service.onboard(draft, scope, 'ceo@example.test', 'ceo');
    expect(saved?.workflowIds).toEqual([]);
    await expect(service.onboard(
      { ...bundle('blocked.pttstore.com', null, []), instantiateWorkflows: false, aiDailyCapUsd: 1.5, workflows: [] },
      scope,
      'sales@example.test',
      'sales',
    )).rejects.toMatchObject({ status: 403 });
    await service.onboard(
      { ...bundle('capped.pttstore.com', null, []), instantiateWorkflows: false, aiDailyCapUsd: 1.5, workflows: [] },
      scope,
      'mkl@example.test',
      'mkl',
    );
    const caps = await query(`SELECT daily_cap_usd::float AS n FROM automation_budget_caps WHERE provider = 'all'`);
    expect(Number(caps.rows[0].n)).toBe(1.5);
    const dfs = await query(`SELECT COUNT(*)::int AS n FROM automation_budget_caps WHERE provider = 'dataforseo'`);
    expect(Number(dfs.rows[0].n)).toBe(0);
  });

  it('keeps a restricted approver inside site scope and lets an onboarder search every customer', async () => {
    const scopeLimited = { restricted: true, allowedClientIds: [CLIENT] };
    const approver = await service.searchCustomers('', scopeLimited, false);
    expect(approver?.map((row) => row.id)).toEqual(['42']);
    const onboarder = await service.searchCustomers('', scopeLimited, true);
    expect(onboarder?.some((row) => row.id === '99')).toBe(true);
    await expect(service.createCustomerProject('99', 'Moi', scopeLimited)).rejects.toMatchObject({ status: 403 });
    for (let index = 0; index < 40; index += 1) {
      await query(`INSERT INTO crm_customers (id, name) VALUES (${200 + index}, 'Khach ${index}')`);
    }
    const page = await repo.searchCustomers('', null);
    expect(page).toHaveLength(30);
  });

  it('does not keep a cap when a later statement in the same transaction fails', async () => {
    const template = findSeoTemplate('WF02');
    if (!template) throw new Error('missing WF02');
    const workflow = instantiateSeoTemplate(template, {
      customerId: '42', customerName: 'PTT Store', projectId: null, clientId: CLIENT, siteId: null,
    });
    const broken = { ...workflow, status: 'active' as 'draft' };
    await expect(repo.saveOnboarding(
      bundle('pttstore.com', null, []),
      [broken],
      'mkl@example.test',
      [{ provider: 'dataforseo', dailyCapUsd: 9 }],
    )).rejects.toThrow('template_must_stay_draft');
    const caps = await query(`SELECT COUNT(*)::int AS n FROM automation_budget_caps WHERE provider = 'dataforseo'`);
    expect(Number(caps.rows[0].n)).toBe(0);
  });

  it('does not reactivate a cap when only the amount changes', async () => {
    await query(`UPDATE automation_budget_caps SET active = FALSE WHERE provider = 'all'`);
    await service.onboard(
      { ...bundle('quiet.pttstore.com', null, []), instantiateWorkflows: false, aiDailyCapUsd: 4, workflows: [] },
      scope,
      'mkl@example.test',
      'mkl',
    );
    const row = await query(`SELECT active, daily_cap_usd::float AS n FROM automation_budget_caps WHERE provider = 'all'`);
    expect(row.rows[0].active).toBe(false);
    expect(Number(row.rows[0].n)).toBe(4);
  });

  it('rejects a duplicate seo project name', async () => {
    await query(`CREATE SCHEMA IF NOT EXISTS seo_aeo`);
    await query(`CREATE TABLE IF NOT EXISTS seo_aeo.seo_projects (id SERIAL PRIMARY KEY, customer_id INT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active')`);
    const first = await repo.insertCustomerProject('42', 'pSEO');
    expect(first.name).toBe('pSEO');
    await expect(repo.insertCustomerProject('42', 'pseo')).rejects.toMatchObject({ status: 409 });
  });

  it('stores a typed project name and an existing seo project without using the domain', async () => {
    await query(`CREATE SCHEMA IF NOT EXISTS seo_aeo`);
    await query(`CREATE TABLE IF NOT EXISTS seo_aeo.seo_projects (
      id SERIAL PRIMARY KEY, customer_id INT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
    )`);
    const named = await service.onboard(
      { ...bundle('named.example.test', null, []), projectName: 'Spa Ha Noi', instantiateWorkflows: false, workflows: [] },
      scope,
      null,
      null,
    );
    const namedRow = await query(`SELECT project_name FROM seo_agent_sites WHERE id = $1::uuid`, [named?.siteId]);
    expect(namedRow.rows[0].project_name).toBe('Spa Ha Noi');

    const created = await query(`INSERT INTO seo_aeo.seo_projects (customer_id, name) VALUES (42, 'Du an co san') RETURNING id::text`);
    const linked = await service.onboard(
      {
        ...bundle('linked.example.test', null, []),
        projectName: '   ',
        seoProjectId: String(created.rows[0].id),
        instantiateWorkflows: false,
        workflows: [],
      },
      scope,
      null,
      null,
    );
    const stored = await query(`SELECT project_name, seo_project_id::text AS seo_project_id FROM seo_agent_sites WHERE id = $1::uuid`, [linked?.siteId]);
    expect(stored.rows[0].project_name).toBe('Du an co san');
    expect(stored.rows[0].seo_project_id).toBe(String(created.rows[0].id));
    expect(stored.rows[0].project_name).not.toBe('linked.example.test');

    await expect(service.onboard(
      { ...bundle('blank.example.test', null, []), projectName: '   ', instantiateWorkflows: false, workflows: [] },
      scope,
      null,
      null,
    )).rejects.toMatchObject({ status: 400, response: { error: 'project_required' } });
    const blankRows = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites WHERE domain = 'blank.example.test'`);
    expect(Number(blankRows.rows[0].n)).toBe(0);
  });

  it('aborts the migration on www and case duplicates without deleting rows', async () => {
    await query(
      `INSERT INTO seo_agent_sites (customer_id, client_id, domain, base_url, project_name)
       VALUES (42, $1::uuid, 'WWW.Example.com', 'https://example.com', 'A'),
              (42, $1::uuid, 'example.com', 'https://example.com', 'B')`,
      [CLIENT],
    );
    const sql = readFileSync(join(__dirname, '../../../../deploy/sql/seo-agent-batch2.sql'), 'utf8');
    await expect(execSql(sql)).rejects.toThrow(/duplicate/);
    await query('ROLLBACK');
    const left = await query(`SELECT COUNT(*)::int AS n FROM seo_agent_sites WHERE lower(domain) IN ('www.example.com', 'example.com')`);
    expect(Number(left.rows[0].n)).toBe(2);
  });

  it('returns crm_customers.code when the column exists and never invents one', async () => {
    await query(`ALTER TABLE crm_customers ADD COLUMN IF NOT EXISTS code TEXT`);
    await query(`UPDATE crm_customers SET code = 'PTT' WHERE id = 42`);
    await query(`UPDATE crm_customers SET code = '' WHERE id = 99`);
    const named = await repo.searchCustomers('PTT', null);
    expect(named.find((row) => row.id === '42')?.code).toBe('PTT');
    const byId = await repo.searchCustomers('99', null);
    expect(byId.find((row) => row.id === '99')?.code).toBeNull();
  });
});
