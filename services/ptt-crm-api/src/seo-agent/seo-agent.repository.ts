import { BadRequestException, ConflictException, Injectable, OnModuleDestroy, UnprocessableEntityException } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { classifyClientRef } from './seo-client-ref';
import { severityGroup } from './seo-emit';
import { normalizeSiteDomain, requireOnboardingProject } from './seo-onboarding.util';
import { SeoImportBundle } from './seo-excel';
import { InstantiatedSeoWorkflow } from './seo-templates';

export interface SeoItemRow {
  id: string;
  customer_id: string;
  client_id: string | null;
  project_id: string | null;
  site_id: string | null;
  domain: string | null;
  proposal_type: string;
  workflow_code: string | null;
  severity: string;
  severity_group: string;
  title: string;
  status: string;
  payload_json: Record<string, unknown>;
  evidence_json: Record<string, unknown>;
  approval_id: string | null;
  expires_at: string;
  kind?: string;
  external_ref?: string | null;
  summary?: string | null;
  parent_item_id?: string | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
}

@Injectable()
export class SeoAgentRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  /** Integration tests run the lookup SQL on PGlite. */
  useQueryExecutor(executor: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }): void {
    this.pool = executor as Pool;
  }

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async approvalTtlHours(): Promise<number | null> {
    const result = await this.db.query(
      `SELECT value_json->>'hours' AS hours FROM automation_settings WHERE key = 'approval_ttl_hours'`,
    );
    const hours = Number(result.rows[0]?.hours);
    return Number.isFinite(hours) && hours > 0 ? hours : null;
  }

  async listItems(clientIds: string[] | null, status: string | null): Promise<SeoItemRow[]> {
    const result = await this.db.query(
      `SELECT i.id::text, i.customer_id::text, i.client_id::text, i.project_id::text, i.site_id::text,
              s.domain, i.proposal_type, i.workflow_code, i.severity, i.title, i.summary, i.status,
              CASE WHEN i.severity = 'critical' THEN 'critical' WHEN i.severity IN ('high', 'medium') THEN 'warning' ELSE 'info' END AS severity_group,
              i.payload_json, i.evidence_json, i.approval_id::text, i.expires_at, i.decided_by,
              i.decided_at, i.decision_note, i.created_at, i.kind, i.external_ref, i.parent_item_id::text
         FROM seo_agent_items i
         LEFT JOIN seo_agent_sites s ON s.id = i.site_id
        WHERE ($1::uuid[] IS NULL OR i.client_id = ANY($1::uuid[]))
          AND ($2::text IS NULL OR i.status = $2)
        ORDER BY i.created_at DESC
        LIMIT 200`,
      [clientIds, status],
    );
    return result.rows.map(mapItem);
  }

  async getItem(id: string): Promise<SeoItemRow | null> {
    const result = await this.db.query(
      `SELECT i.id::text, i.customer_id::text, i.client_id::text, i.project_id::text, i.site_id::text,
              s.domain, i.proposal_type, i.workflow_code, i.severity, i.title, i.summary, i.status,
              CASE WHEN i.severity = 'critical' THEN 'critical' WHEN i.severity IN ('high', 'medium') THEN 'warning' ELSE 'info' END AS severity_group,
              i.payload_json, i.evidence_json, i.approval_id::text, i.expires_at, i.decided_by,
              i.decided_at, i.decision_note, i.created_at, i.kind, i.external_ref, i.parent_item_id::text
         FROM seo_agent_items i
         LEFT JOIN seo_agent_sites s ON s.id = i.site_id
        WHERE i.id = $1::uuid`,
      [id],
    );
    return result.rows[0] ? mapItem(result.rows[0]) : null;
  }

  async itemCounts(clientIds: string[] | null): Promise<Record<string, number>> {
    const result = await this.db.query(
      `SELECT status, COUNT(*)::int AS n
         FROM seo_agent_items
        WHERE ($1::uuid[] IS NULL OR client_id = ANY($1::uuid[]))
        GROUP BY status`,
      [clientIds],
    );
    const counts: Record<string, number> = { pending: 0, approved: 0, rejected: 0, expired: 0 };
    result.rows.forEach((row) => { counts[String(row.status)] = Number(row.n); });
    return counts;
  }

  async expireDue(clientIds: string[] | null): Promise<number> {
    const result = await this.db.query(
      `UPDATE seo_agent_items
          SET status = 'expired'
        WHERE status = 'pending' AND expires_at <= NOW()
          AND ($1::uuid[] IS NULL OR client_id = ANY($1::uuid[]))
        RETURNING id`,
      [clientIds],
    );
    return result.rowCount ?? 0;
  }

  async decideItem(id: string, status: 'approved' | 'rejected' | 'expired', actor: string | null, note: string | null): Promise<void> {
    await this.db.query(
      `UPDATE seo_agent_items
          SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
        WHERE id = $1::uuid AND status = 'pending'`,
      [id, status, actor, note],
    );
    await this.db.query(
      `INSERT INTO seo_agent_item_events (item_id, action, actor, note) VALUES ($1::uuid, $2, $3, $4)`,
      [id, status, actor, note],
    );
    await this.db.query(
      `UPDATE automation_approvals a
          SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
         FROM seo_agent_items i
        WHERE i.id = $1::uuid AND a.id = i.approval_id AND a.status = 'pending'`,
      [id, status === 'expired' ? 'expired' : status, actor, note],
    );
  }

  async listSites(clientIds: string[] | null): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, customer_id::text, client_id::text, project_id::text, project_name, domain, base_url,
              sitemap_url, gsc_property, industry, url_pattern, owner_authorized, max_urls
         FROM seo_agent_sites
        WHERE active IS TRUE
          AND ($1::uuid[] IS NULL OR client_id = ANY($1::uuid[]))
        ORDER BY domain`,
      [clientIds],
    );
    return result.rows;
  }

  async updateSiteConfig(id: string, input: {
    maxUrls?: number | null;
    brandDomains?: string[] | null;
    competitors?: unknown[] | null;
    urlPattern?: string | null;
    sitemapHosts?: string[] | null;
    audit?: { actor: string | null; diff: Record<string, unknown> } | null;
  }): Promise<Record<string, unknown> | null> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE seo_agent_sites
            SET max_urls = COALESCE($2, max_urls),
                brand_domains = COALESCE($3::text[], brand_domains),
                competitors = COALESCE($4::jsonb, competitors),
                url_pattern = COALESCE($5, url_pattern),
                sitemap_hosts = COALESCE($6::text[], sitemap_hosts)
          WHERE id = $1::uuid
          RETURNING id::text, max_urls, brand_domains, competitors, url_pattern, sitemap_hosts`,
        [id, input.maxUrls ?? null, input.brandDomains ?? null, input.competitors ? JSON.stringify(input.competitors) : null, input.urlPattern ?? null, input.sitemapHosts ?? null],
      );
      if (result.rows[0] && input.audit) {
        const ready = await client.query(`SELECT to_regclass('public.admin_audit_log') AS name`);
        if (ready.rows[0]?.name) {
          await client.query(
            `INSERT INTO admin_audit_log
               (event_type, actor_email, category, severity, subject_label, subject_id, action, summary, diff_json)
             VALUES ('seo_site_config_updated', $1, 'config', 'info', 'seo site config', $2, 'update', 'Updated SEO site config', $3::jsonb)`,
            [input.audit.actor || '', id, JSON.stringify(input.audit.diff)],
          );
        }
      }
      await client.query('COMMIT');
      return result.rows[0] ?? null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getSite(id: string): Promise<Record<string, unknown> | null> {
    const result = await this.db.query(
      `SELECT id::text, customer_id::text, client_id::text, project_id::text, project_name, domain, base_url,
              sitemap_url, gsc_property, industry, language_code, market_code, url_pattern, receive_channel,
              brand_names, brand_domains, competitors, owner_authorized, max_urls, sitemap_hosts
         FROM seo_agent_sites WHERE id = $1::uuid`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  /** Exact id or exact clients.code. Never inserts. A database error is not turned into not-found. */
  async resolveExistingClient(raw: string | null | undefined): Promise<string> {
    const ref = classifyClientRef(raw);
    if (ref.kind === 'empty') throw new UnprocessableEntityException({ error: 'client_not_found' });
    if (ref.kind === 'invalid_uuid') throw new BadRequestException({ error: 'invalid_client_id' });
    const result = ref.kind === 'uuid'
      ? await this.db.query(`SELECT id::text FROM clients WHERE id = $1::uuid`, [ref.value])
      : await this.db.query(`SELECT id::text FROM clients WHERE code = $1`, [ref.value]);
    if (result.rows.length > 1) throw new ConflictException({ error: 'client_ambiguous' });
    if (result.rows.length === 0) throw new UnprocessableEntityException({ error: 'client_not_found' });
    return String(result.rows[0].id);
  }

  async searchClients(query: string, clientIds: string[] | null): Promise<Array<{ id: string; code: string; name: string }>> {
    const q = query.trim().replace(/[%_]/g, '');
    if (q.length < 1) return [];
    const result = await this.db.query(
      `SELECT id::text, code, name FROM clients
        WHERE (code ILIKE $1 OR name ILIKE $1)
          AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
        ORDER BY code
        LIMIT 20`,
      [`%${q}%`, clientIds],
    );
    return result.rows.map((row) => ({ id: String(row.id), code: String(row.code), name: String(row.name) }));
  }

  /**
   * clientIds null: every match, still capped at 30.
   * A list: only customers that already have a site for one of those clients.
   * Callers decide who may pass null. There is no customer-client column to join.
   */
  async searchCustomers(query: string, clientIds: string[] | null): Promise<Array<{ id: string; name: string }>> {
    const q = query.trim().replace(/[%_]/g, '');
    const params: unknown[] = [q, `%${q}%`];
    let link = '';
    if (clientIds) {
      params.push(clientIds);
      link = `AND EXISTS (SELECT 1 FROM seo_agent_sites s WHERE s.customer_id = c.id AND s.client_id = ANY($3::uuid[]))`;
    }
    const result = await this.db.query(
      `SELECT c.id::text, c.name
         FROM crm_customers c
        WHERE ($1 = '' OR c.name ILIKE $2 OR c.id::text = $1)
          ${link}
        ORDER BY c.name
        LIMIT 30`,
      params,
    );
    return result.rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') }));
  }

  async listCustomerProjects(customerId: string): Promise<{ available: boolean; projectCount: number; tier: string | null; projects: Array<{ id: string; name: string; status: string }> }> {
    try {
      const projects = await this.db.query(
        `SELECT id::text, name, status FROM seo_aeo.seo_projects WHERE customer_id = $1::int ORDER BY name`,
        [customerId],
      );
      const tier = await this.db.query(
        `SELECT contract_tier FROM seo_aeo.seo_client_settings WHERE customer_id = $1::int`,
        [customerId],
      );
      return {
        available: true,
        projectCount: projects.rows.length,
        tier: tier.rows[0]?.contract_tier ? String(tier.rows[0].contract_tier) : null,
        projects: projects.rows.map((row) => ({ id: String(row.id), name: String(row.name ?? ''), status: String(row.status ?? '') })),
      };
    } catch (err) {
      if ((err as { code?: string }).code === '42P01' || (err as { code?: string }).code === '3F000') {
        return { available: false, projectCount: 0, tier: null, projects: [] };
      }
      throw err;
    }
  }

  async insertCustomerProject(customerId: string, name: string): Promise<{ id: string; name: string }> {
    const existing = await this.db.query(
      `SELECT id::text FROM seo_aeo.seo_projects WHERE customer_id = $1::int AND lower(name) = lower($2) LIMIT 1`,
      [customerId, name],
    );
    if (existing.rows[0]) {
      throw new ConflictException({ error: 'project_name_taken', message: 'Dự án này đã có cho khách hàng.' });
    }
    const result = await this.db.query(
      `INSERT INTO seo_aeo.seo_projects (customer_id, name) VALUES ($1::int, $2) RETURNING id::text, name`,
      [customerId, name],
    );
    return { id: String(result.rows[0].id), name: String(result.rows[0].name ?? name) };
  }

  async listGeoPrompts(clientIds: string[] | null): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT p.industry, p.intent, p.prompt_text, p.priority::text AS priority, s.domain
         FROM seo_agent_geo_prompts p
         JOIN seo_agent_sites s ON s.id = p.site_id
        WHERE p.active IS TRUE
          AND ($1::uuid[] IS NULL OR s.client_id = ANY($1::uuid[]))
        ORDER BY s.domain, p.priority, p.prompt_text`,
      [clientIds],
    );
    return result.rows;
  }

  async listPrompts(siteId: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, site_id::text, industry, intent, prompt_text, priority, active
         FROM seo_agent_geo_prompts WHERE site_id = $1::uuid ORDER BY priority, prompt_text`,
      [siteId],
    );
    return result.rows;
  }

  async insertPrompt(siteId: string, input: { industry: string | null; intent: string | null; promptText: string; priority: number }): Promise<string> {
    try {
      const result = await this.db.query(
        `INSERT INTO seo_agent_geo_prompts (site_id, industry, intent, prompt_text, priority)
         VALUES ($1::uuid, $2, $3, $4, $5)
         RETURNING id::text`,
        [siteId, input.industry, input.intent, input.promptText, input.priority],
      );
      return String(result.rows[0].id);
    } catch (err) {
      throw mapPromptUnique(err);
    }
  }

  async updatePrompt(siteId: string, promptId: string, input: { promptText: string; industry: string | null; intent: string | null; priority: number }): Promise<boolean> {
    try {
      const result = await this.db.query(
        `UPDATE seo_agent_geo_prompts
            SET prompt_text = $3, industry = $4, intent = $5, priority = $6
          WHERE site_id = $1::uuid AND id = $2::uuid`,
        [siteId, promptId, input.promptText, input.industry, input.intent, input.priority],
      );
      return (result.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPromptUnique(err);
    }
  }

  async deletePrompt(siteId: string, promptId: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM seo_agent_geo_prompts WHERE site_id = $1::uuid AND id = $2::uuid`,
      [siteId, promptId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listRankKeywords(siteId: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, keyword, target_url, device, depth, priority
         FROM seo_agent_rank_keywords
        WHERE site_id = $1::uuid AND active IS TRUE
        ORDER BY priority, keyword`,
      [siteId],
    );
    return result.rows;
  }

  /** Updates the daily amount only. A deactivated cap stays inactive. */
  async upsertGlobalDailyCap(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }, provider: string, dailyCapUsd: number, actor: string | null): Promise<void> {
    await client.query(
      `INSERT INTO automation_budget_caps (scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active, updated_by)
       VALUES ('global', '', $1, $2, NULL, TRUE, $3)
       ON CONFLICT (scope, scope_id, provider)
       DO UPDATE SET daily_cap_usd = EXCLUDED.daily_cap_usd, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [provider, dailyCapUsd, actor],
    );
  }

  async listBudgetCaps(): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active FROM automation_budget_caps WHERE active IS TRUE`,
    );
    return result.rows;
  }

  async insertTestRun(input: {
    siteId: string;
    workflowCode: string;
    status: string;
    message: string;
    result: Record<string, unknown>;
    actor: string | null;
  }): Promise<string> {
    const result = await this.db.query(
      `INSERT INTO seo_agent_test_runs (site_id, workflow_code, status, message, result_json, actor)
       VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6)
       RETURNING id::text`,
      [input.siteId, input.workflowCode, input.status, input.message, JSON.stringify(input.result), input.actor],
    );
    return String(result.rows[0].id);
  }

  async listTestRuns(siteId: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, workflow_code, status, message, result_json, actor, created_at
         FROM seo_agent_test_runs WHERE site_id = $1::uuid ORDER BY created_at DESC LIMIT 20`,
      [siteId],
    );
    return result.rows;
  }

  async saveOnboarding(bundle: SeoImportBundle, workflows: InstantiatedSeoWorkflow[], actor: string | null, caps: Array<{ provider: string; dailyCapUsd: number }> = []): Promise<{ siteId: string; projectId: string; workflowIds: string[] }> {
    const required = requireOnboardingProject(bundle);
    const domain = normalizeSiteDomain(bundle.domain);
    const pattern = bundle.urlPattern?.trim() || null;
    const channel = bundle.channel === 'pdf' ? 'pdf' : bundle.channel === 'crm' ? 'crm' : null;
    // project_id is the spend scope (UUID). Excel may supply one. Otherwise it becomes the site id.
    // seo_project_id is the SERIAL seo_aeo.seo_projects id from the picker. It is not the spend scope.
    const linkedProjectId = bundle.projectId?.trim() || null;
    const seoProjectId = required.seoProjectId;
    let projectName = required.projectName;
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      if (seoProjectId) {
        let owned: { rows: Array<Record<string, unknown>> };
        try {
          owned = await client.query(
            `SELECT name FROM seo_aeo.seo_projects WHERE id = $1::int AND customer_id = $2::int`,
            [seoProjectId, bundle.customerId],
          );
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === '42P01' || code === '3F000') {
            throw new BadRequestException({ error: 'seo_project_customer_mismatch', message: 'Dự án không thuộc khách hàng này.' });
          }
          throw err;
        }
        if (!owned.rows[0]) {
          throw new BadRequestException({ error: 'seo_project_customer_mismatch', message: 'Dự án không thuộc khách hàng này.' });
        }
        if (!projectName) projectName = String(owned.rows[0].name ?? '').trim();
      }
      const inserted = await client.query(
        `INSERT INTO seo_agent_sites (
           customer_id, client_id, project_id, project_name, domain, base_url, sitemap_url, gsc_property,
           industry, language_code, market_code, brand_names, brand_domains, competitors, owner_authorized,
           url_pattern, receive_channel, seo_project_id
         ) VALUES (
           $1::bigint, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, FALSE, $15, $16, $17::bigint
         )
         ON CONFLICT (client_id, domain) WHERE client_id IS NOT NULL
         DO UPDATE SET
           project_name = EXCLUDED.project_name,
           base_url = EXCLUDED.base_url,
           sitemap_url = EXCLUDED.sitemap_url,
           gsc_property = EXCLUDED.gsc_property,
           industry = EXCLUDED.industry,
           language_code = EXCLUDED.language_code,
           market_code = EXCLUDED.market_code,
           brand_names = EXCLUDED.brand_names,
           brand_domains = EXCLUDED.brand_domains,
           competitors = EXCLUDED.competitors,
           url_pattern = COALESCE(EXCLUDED.url_pattern, seo_agent_sites.url_pattern),
           receive_channel = COALESCE(EXCLUDED.receive_channel, seo_agent_sites.receive_channel),
           seo_project_id = COALESCE(EXCLUDED.seo_project_id, seo_agent_sites.seo_project_id),
           project_id = CASE
             WHEN EXCLUDED.project_id IS NOT NULL THEN EXCLUDED.project_id
             ELSE COALESCE(seo_agent_sites.project_id, seo_agent_sites.id)
           END
         RETURNING id::text, project_id::text`,
        [
          bundle.customerId, bundle.clientId, linkedProjectId, projectName, domain, bundle.baseUrl, bundle.sitemapUrl,
          bundle.gscProperty, bundle.industry, bundle.language, bundle.market, bundle.brandNames, [domain],
          JSON.stringify(bundle.competitors), pattern, channel, seoProjectId,
        ],
      );
      const siteId = String(inserted.rows[0].id);
      if (!inserted.rows[0].project_id) {
        await client.query(`UPDATE seo_agent_sites SET project_id = id WHERE id = $1::uuid AND project_id IS NULL`, [siteId]);
      }
      const projectId = inserted.rows[0].project_id ? String(inserted.rows[0].project_id) : siteId;
      const clientId = bundle.clientId;
      for (const seed of bundle.seeds) {
        await client.query(
          `INSERT INTO seo_agent_seed_keywords (site_id, industry, keyword, source, active)
           VALUES ($1::uuid, $2, $3, $4, $5)
           ON CONFLICT (site_id, keyword) DO NOTHING`,
          [siteId, seed.industry, seed.keyword, seed.source, seed.active],
        );
      }
      await client.query(
        `INSERT INTO seo_agent_entity_profiles (site_id, org_type, legal_name, alternate_names, logo_url, same_as, faq, faq_page_url, address_country)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
         ON CONFLICT (site_id) DO UPDATE
           SET legal_name = EXCLUDED.legal_name, same_as = EXCLUDED.same_as, faq = EXCLUDED.faq, updated_at = NOW()`,
        [siteId, bundle.entity.orgType, bundle.entity.legalName, bundle.entity.alternateNames, bundle.entity.logoUrl, bundle.entity.sameAs, JSON.stringify(bundle.entity.faq), bundle.entity.faqPageUrl, bundle.entity.addressCountry],
      );
      for (const row of bundle.tracked) {
        await client.query(
          `INSERT INTO seo_agent_rank_keywords (site_id, keyword, target_url, location_code, language_code, device, depth, priority, active)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (site_id, keyword, location_code, language_code, device) DO NOTHING`,
          [siteId, row.keyword, row.targetUrl, row.locationCode, row.languageCode, row.device, row.depth, row.priority, row.active],
        );
      }
      for (const prompt of bundle.prompts) {
        await client.query(
          `INSERT INTO seo_agent_geo_prompts (site_id, industry, intent, prompt_text, priority)
           VALUES ($1::uuid, $2, $3, $4, $5)
           ON CONFLICT (site_id, prompt_text) DO UPDATE
             SET industry = EXCLUDED.industry, intent = EXCLUDED.intent, priority = EXCLUDED.priority, active = TRUE`,
          [siteId, prompt.industry, prompt.intent, prompt.promptText, prompt.priority],
        );
      }
      for (const cap of caps) {
        await this.upsertGlobalDailyCap(client, cap.provider, cap.dailyCapUsd, actor);
      }
      const workflowIds: string[] = [];
      for (const workflow of workflows) {
        workflow.definition.site_id = siteId;
        workflow.definition.project_id = projectId;
        for (const node of workflow.nodes) {
          node.config = { ...node.config, site_id: siteId, project_id: projectId, customer_id: bundle.customerId };
        }
        workflowIds.push(await insertDraftWorkflow(client, workflow, bundle.customerId, projectId, clientId, actor));
      }
      await client.query('COMMIT');
      return { siteId, projectId, workflowIds };
    } catch (err) {
      await client.query('ROLLBACK');
      throw mapSiteUnique(err);
    } finally {
      client.release();
    }
  }

  async insertDraftWorkflow(workflow: InstantiatedSeoWorkflow, customerId: string, projectId: string | null, clientId: string | null, actor: string | null): Promise<string> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const id = await insertDraftWorkflow(client, workflow, customerId, projectId, clientId, actor);
      await client.query('COMMIT');
      return id;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listReports(clientIds: string[] | null): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, customer_id::text, client_id::text, project_id::text, site_id::text, title,
              period_from, period_to, kpis, created_at
         FROM seo_agent_reports
        WHERE ($1::uuid[] IS NULL OR client_id = ANY($1::uuid[]))
        ORDER BY created_at DESC
        LIMIT 50`,
      [clientIds],
    );
    return result.rows;
  }

  async getReport(id: string): Promise<Record<string, unknown> | null> {
    const result = await this.db.query(
      `SELECT id::text, customer_id::text, client_id::text, project_id::text, site_id::text, title,
              content_md, kpis, period_from, period_to, created_at
         FROM seo_agent_reports WHERE id = $1::uuid`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async insertReport(input: {
    siteId: string | null;
    customerId: string;
    clientId: string | null;
    projectId: string | null;
    title: string;
    markdown: string;
    kpis: Record<string, unknown>;
    periodFrom: string;
    periodTo: string;
  }): Promise<string> {
    const result = await this.db.query(
      `INSERT INTO seo_agent_reports (site_id, customer_id, client_id, project_id, title, content_md, kpis, period_from, period_to)
       VALUES ($1::uuid, $2::bigint, $3::uuid, $4::uuid, $5, $6, $7::jsonb, $8::date, $9::date)
       RETURNING id::text`,
      [input.siteId, input.customerId, input.clientId, input.projectId, input.title, input.markdown, JSON.stringify(input.kpis), input.periodFrom, input.periodTo],
    );
    return String(result.rows[0].id);
  }

  async loadStore(siteId: string): Promise<Record<string, unknown>> {
    const site = await this.getSite(siteId);
    const seeds = await this.db.query(`SELECT keyword, industry FROM seo_agent_seed_keywords WHERE site_id = $1::uuid AND active IS TRUE`, [siteId]);
    const prompts = await this.db.query(
      `SELECT id::text, prompt_text, priority, industry, intent
         FROM seo_agent_geo_prompts
        WHERE site_id = $1::uuid AND active IS TRUE
        ORDER BY priority ASC, prompt_text ASC`,
      [siteId],
    );
    const entity = await this.db.query(
      `SELECT org_type, legal_name, alternate_names, logo_url, description, telephone, email,
              street_address, address_locality, address_region, postal_code, address_country,
              same_as, faq, faq_page_url
         FROM seo_agent_entity_profiles WHERE site_id = $1::uuid`,
      [siteId],
    );
    const pages = await this.db.query(
      `SELECT url, title, meta_desc, h1, text_excerpt, inlinks, is_orphan, content_hash, word_count, status_code, is_key
         FROM seo_agent_pages WHERE site_id = $1::uuid`,
      [siteId],
    );
    const auditCodes = await this.db.query(
      `SELECT i.code
         FROM seo_agent_issues i
         JOIN seo_agent_audits a ON a.id = i.audit_id
        WHERE a.site_id = $1::uuid AND a.audit_type = 'geo_onsite'
          AND a.id = (
            SELECT id FROM seo_agent_audits
             WHERE site_id = $1::uuid AND audit_type = 'geo_onsite'
             ORDER BY started_at DESC LIMIT 1
          )`,
      [siteId],
    );
    const issues = await this.db.query(
      `SELECT i.severity, i.code, i.message, i.url
         FROM seo_agent_issues i
         JOIN seo_agent_audits a ON a.id = i.audit_id
        WHERE a.site_id = $1::uuid AND a.audit_type = 'technical'
          AND a.id = (
            SELECT id FROM seo_agent_audits
             WHERE site_id = $1::uuid AND audit_type = 'technical'
             ORDER BY started_at DESC LIMIT 1
          )`,
      [siteId],
    );
    const ranks = await this.db.query(
      `SELECT keyword, check_date::text AS check_date, rank_absolute, tracked_id::text AS tracked_id
         FROM (
           SELECT keyword, check_date, rank_absolute, tracked_id,
                  ROW_NUMBER() OVER (PARTITION BY tracked_id ORDER BY check_date DESC) AS rn
             FROM seo_agent_rank_history
            WHERE site_id = $1::uuid
         ) ranked
        WHERE rn <= 2
        ORDER BY tracked_id, check_date DESC`,
      [siteId],
    );
    const geo = await this.db.query(
      `SELECT engine, brand_mentioned, own_domain_cited, sentiment, ran_at
         FROM seo_agent_geo_results
        WHERE site_id = $1::uuid AND ran_at >= NOW() - INTERVAL '7 days'
        ORDER BY ran_at DESC`,
      [siteId],
    );
    const gscDaily = await this.db.query(
      `SELECT day::text AS day, clicks, impressions, ctr, position
         FROM seo_agent_gsc_daily
        WHERE site_id = $1::uuid
          AND day >= ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 55)
        ORDER BY day`,
      [siteId],
    );
    const pageMetrics = await this.db.query(
      `SELECT DISTINCT ON (url) url, perf_score, lcp_ms, cls, crux_available
         FROM seo_agent_page_metrics
        WHERE site_id = $1::uuid
        ORDER BY url, measured_at DESC`,
      [siteId],
    );
    const rankKeywords = await this.db.query(
      `SELECT id::text, keyword, target_url, device, depth, location_code, language_code
         FROM seo_agent_rank_keywords
        WHERE site_id = $1::uuid AND active IS TRUE
        ORDER BY priority, keyword`,
      [siteId],
    );
    const clusters = await this.db.query(
      `SELECT id::text, cluster_key, label, main_keyword, intent, keywords, target_url, status, priority_score
         FROM seo_agent_keyword_clusters
        WHERE site_id = $1::uuid AND status = 'proposed' AND brief_id IS NULL
        ORDER BY priority_score DESC NULLS LAST`,
      [siteId],
    );
    const gscQueries = await this.db.query(
      `SELECT query, SUM(impressions)::int AS impressions, MAX(page) AS page
         FROM seo_agent_gsc_queries
        WHERE site_id = $1::uuid
          AND window_end >= ((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 90)
        GROUP BY query
       HAVING SUM(impressions) >= 5`,
      [siteId],
    );
    const freshKeywords = await this.db.query(
      `SELECT m.keyword, m.search_volume, m.keyword_difficulty
         FROM seo_agent_keyword_metrics m
        WHERE m.location_code = 2704 AND m.language_code = 'vi'
          AND m.fetched_at >= NOW() - INTERVAL '30 days'
          AND (
            EXISTS (
              SELECT 1 FROM seo_agent_seed_keywords s
               WHERE s.site_id = $1::uuid AND lower(s.keyword) = lower(m.keyword)
            )
            OR EXISTS (
              SELECT 1 FROM seo_agent_gsc_queries g
               WHERE g.site_id = $1::uuid AND lower(g.query) = lower(m.keyword)
            )
          )
        ORDER BY m.fetched_at DESC
        LIMIT 1000`,
      [siteId],
    );
    const cachedEmbeddings = await this.db.query(
      `SELECT ref_key, embedding, content_hash FROM seo_agent_embeddings
        WHERE site_id = $1::uuid AND kind = 'keyword'`,
      [siteId],
    );
    const measuredToday = await this.db.query(
      `SELECT DISTINCT keyword FROM seo_agent_rank_history
        WHERE site_id = $1::uuid AND check_date = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`,
      [siteId],
    );
    const technical = await this.db.query(
      `SELECT score FROM seo_agent_audits
        WHERE site_id = $1::uuid AND audit_type = 'technical'
        ORDER BY started_at DESC LIMIT 1`,
      [siteId],
    );
    const pending = await this.db.query(
      `SELECT COUNT(*)::int AS n FROM seo_agent_items WHERE site_id = $1::uuid AND status = 'pending'`,
      [siteId],
    );
    const customer = await this.db.query(
      `SELECT c.name FROM crm_customers c JOIN seo_agent_sites s ON s.customer_id = c.id WHERE s.id = $1::uuid`,
      [siteId],
    );
    const spend = await this.db.query(
      `SELECT COALESCE(SUM(cost_usd), 0)::float AS n
         FROM automation_cost_ledger
        WHERE customer_id = (SELECT customer_id FROM seo_agent_sites WHERE id = $1::uuid)
          AND created_at >= date_trunc('week', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      [siteId],
    );
    return {
      site,
      seeds: seeds.rows,
      prompts: prompts.rows,
      entity: entity.rows[0] ?? null,
      pages: pages.rows,
      auditCodes: auditCodes.rows.map((row) => String(row.code)),
      issues: issues.rows,
      ranks: ranks.rows,
      geo: geo.rows,
      gscDaily: gscDaily.rows,
      pageMetrics: pageMetrics.rows,
      rankKeywords: rankKeywords.rows,
      clusters: clusters.rows,
      proposalsPending: Number(pending.rows[0]?.n ?? 0),
      ledgerSpendWeek: Number(spend.rows[0]?.n ?? 0),
      customerName: customer.rows[0]?.name ? String(customer.rows[0].name) : '',
      technicalScore: technical.rows[0]?.score ?? null,
      gscQueries: gscQueries.rows,
      freshKeywords: freshKeywords.rows,
      cachedEmbeddings: cachedEmbeddings.rows,
      measuredToday: measuredToday.rows,
    };
  }

  async nextRef(): Promise<number> {
    const result = await this.db.query(`SELECT nextval('seo_agent_ref_seq')::int AS n`);
    return Number(result.rows[0].n);
  }

  async openAlertExists(siteId: string, workflowCode: string, fingerprint: string): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1 FROM seo_agent_items
        WHERE site_id = $1::uuid AND workflow_code = $2 AND kind = 'alert' AND status = 'open'
          AND payload_json->>'fingerprint' = $3
          AND created_at >= NOW() - INTERVAL '24 hours'
        LIMIT 1`,
      [siteId, workflowCode, fingerprint],
    );
    return Boolean(result.rows[0]);
  }

  async insertItem(input: {
    customerId: string;
    clientId: string | null;
    projectId: string | null;
    siteId: string | null;
    proposalType: string;
    workflowCode: string | null;
    severity: string;
    title: string;
    payload: Record<string, unknown>;
    evidence: Record<string, unknown>;
    expiresAt: Date;
    kind?: string;
    status?: string;
    summary?: string | null;
    runId?: string | null;
    executionId?: string | null;
    parentItemId?: string | null;
    externalRef?: string | null;
    reportId?: string | null;
  }): Promise<string> {
    const kind = input.kind || (input.proposalType === 'report' ? 'report' : input.proposalType === 'alert' ? 'alert' : 'proposal');
    const status = input.status || (kind === 'alert' ? 'open' : 'pending');
    const result = await this.db.query(
      `INSERT INTO seo_agent_items (
         customer_id, client_id, project_id, site_id, proposal_type, workflow_code, severity, title,
         payload_json, evidence_json, expires_at, kind, status, summary, run_id, execution_id,
         parent_item_id, external_ref, report_id
       ) VALUES (
         $1::bigint, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11,
         $12, $13, $14, $15, $16::uuid, $17::uuid, $18, $19::uuid
       )
       RETURNING id::text`,
      [
        input.customerId, input.clientId, input.projectId, input.siteId, input.proposalType, input.workflowCode,
        input.severity, input.title, JSON.stringify(input.payload), JSON.stringify(input.evidence), input.expiresAt,
        kind, status, input.summary ?? null, input.runId ?? null, input.executionId ?? null, input.parentItemId ?? null,
        input.externalRef ?? null, input.reportId ?? null,
      ],
    );
    const id = String(result.rows[0].id);
    await this.db.query(
      `INSERT INTO seo_agent_item_events (item_id, action, note) VALUES ($1::uuid, 'created', 'agent')`,
      [id],
    );
    return id;
  }
}

async function insertDraftWorkflow(
  client: PoolClient,
  workflow: InstantiatedSeoWorkflow,
  customerId: string,
  projectId: string | null,
  clientId: string | null,
  actor: string | null,
): Promise<string> {
  if (workflow.status !== 'draft' || workflow.activates) {
    throw new Error('template_must_stay_draft');
  }
  const inserted = await client.query(
    `INSERT INTO automation_workflows (name, trigger_type, status, definition_json, created_by, customer_id, project_id, client_id)
     VALUES ($1, $2, 'draft', $3::jsonb, $4, $5::bigint, $6::uuid, $7::uuid)
     RETURNING id::text, status`,
    [workflow.name, workflow.triggerType, JSON.stringify(workflow.definition), actor, customerId, projectId, clientId],
  );
  if (String(inserted.rows[0].status) !== 'draft') throw new Error('template_must_stay_draft');
  const id = String(inserted.rows[0].id);
  for (const node of workflow.nodes) {
    await client.query(
      `INSERT INTO automation_workflow_nodes (workflow_id, node_key, node_type, config_json, next_node_key, sort_order)
       VALUES ($1::uuid, $2, $3, $4::jsonb, $5, $6)`,
      [id, node.nodeKey, node.nodeType, JSON.stringify(node.config), node.nextNodeKey, node.sortOrder],
    );
  }
  return id;
}

function mapSiteUnique(err: unknown): unknown {
  const code = (err as { code?: string }).code;
  const constraint = String((err as { constraint?: string }).constraint ?? '');
  const siteConstraint = constraint.startsWith('seo_agent_sites') || constraint === 'uq_seo_agent_sites_client_domain';
  if (code === '23505' && siteConstraint) {
    throw new ConflictException({
      error: 'site_domain_taken',
      message: 'Domain này đã gắn với khách hàng CRM này hoặc một client khác. Không tạo thêm site.',
    });
  }
  return err;
}

function mapPromptUnique(err: unknown): unknown {
  if ((err as { code?: string }).code !== '23505') return err;
  throw new ConflictException({
    error: 'prompt_duplicate',
    message: 'Prompt này đã có trên site.',
  });
}

function mapItem(row: Record<string, unknown>): SeoItemRow {
  return {
    id: String(row.id),
    customer_id: String(row.customer_id),
    client_id: row.client_id ? String(row.client_id) : null,
    project_id: row.project_id ? String(row.project_id) : null,
    site_id: row.site_id ? String(row.site_id) : null,
    domain: row.domain ? String(row.domain) : null,
    proposal_type: String(row.proposal_type),
    workflow_code: row.workflow_code ? String(row.workflow_code) : null,
    severity: String(row.severity),
    severity_group: row.severity_group ? String(row.severity_group) : severityGroup(String(row.severity)),
    title: String(row.title),
    status: String(row.status),
    payload_json: (row.payload_json as Record<string, unknown>) ?? {},
    evidence_json: (row.evidence_json as Record<string, unknown>) ?? {},
    approval_id: row.approval_id ? String(row.approval_id) : null,
    expires_at: row.expires_at ? String(row.expires_at) : '',
    kind: row.kind ? String(row.kind) : 'proposal',
    external_ref: row.external_ref ? String(row.external_ref) : null,
    summary: row.summary == null ? null : String(row.summary),
    parent_item_id: row.parent_item_id ? String(row.parent_item_id) : null,
    decided_by: row.decided_by ? String(row.decided_by) : null,
    decided_at: row.decided_at ? String(row.decided_at) : null,
    decision_note: row.decision_note ? String(row.decision_note) : null,
    created_at: String(row.created_at),
  };
}
