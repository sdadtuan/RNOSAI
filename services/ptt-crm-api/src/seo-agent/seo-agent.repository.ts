import { BadRequestException, ConflictException, Injectable, OnModuleDestroy, UnprocessableEntityException } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { classifyClientRef } from './seo-client-ref';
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
  title: string;
  status: string;
  payload_json: Record<string, unknown>;
  evidence_json: Record<string, unknown>;
  approval_id: string | null;
  expires_at: string;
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
              s.domain, i.proposal_type, i.workflow_code, i.severity, i.title, i.status,
              i.payload_json, i.evidence_json, i.approval_id::text, i.expires_at, i.decided_by,
              i.decided_at, i.decision_note, i.created_at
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
              s.domain, i.proposal_type, i.workflow_code, i.severity, i.title, i.status,
              i.payload_json, i.evidence_json, i.approval_id::text, i.expires_at, i.decided_by,
              i.decided_at, i.decision_note, i.created_at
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
              sitemap_url, gsc_property, industry, owner_authorized, max_urls
         FROM seo_agent_sites
        WHERE active IS TRUE
          AND ($1::uuid[] IS NULL OR client_id = ANY($1::uuid[]))
        ORDER BY domain`,
      [clientIds],
    );
    return result.rows;
  }

  async getSite(id: string): Promise<Record<string, unknown> | null> {
    const result = await this.db.query(
      `SELECT id::text, customer_id::text, client_id::text, project_id::text, project_name, domain, base_url,
              sitemap_url, gsc_property, industry, brand_names, brand_domains, competitors,
              owner_authorized, max_urls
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

  async saveOnboarding(bundle: SeoImportBundle, workflows: InstantiatedSeoWorkflow[], actor: string | null): Promise<{ siteId: string; workflowIds: string[] }> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const site = await client.query(
        `INSERT INTO seo_agent_sites (
           customer_id, client_id, project_id, project_name, domain, base_url, sitemap_url, gsc_property,
           industry, language_code, market_code, brand_names, brand_domains, competitors, owner_authorized
         ) VALUES (
           $1::bigint, $2::uuid, COALESCE($3::uuid, gen_random_uuid()), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, FALSE
         )
         ON CONFLICT (customer_id, domain) DO UPDATE
           SET client_id = EXCLUDED.client_id,
               project_name = EXCLUDED.project_name,
               base_url = EXCLUDED.base_url,
               sitemap_url = EXCLUDED.sitemap_url,
               gsc_property = EXCLUDED.gsc_property,
               industry = EXCLUDED.industry,
               brand_names = EXCLUDED.brand_names,
               competitors = EXCLUDED.competitors
         RETURNING id::text, project_id::text, client_id::text`,
        [
          bundle.customerId,
          bundle.clientId,
          bundle.projectId,
          bundle.projectName,
          bundle.domain,
          bundle.baseUrl,
          bundle.sitemapUrl,
          bundle.gscProperty,
          bundle.industry,
          bundle.language,
          bundle.market,
          bundle.brandNames,
          [bundle.domain],
          JSON.stringify(bundle.competitors),
        ],
      );
      const siteId = String(site.rows[0].id);
      const projectId = String(site.rows[0].project_id);
      const clientId = site.rows[0].client_id ? String(site.rows[0].client_id) : null;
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
           ON CONFLICT (site_id, prompt_text) DO NOTHING`,
          [siteId, prompt.industry, prompt.intent, prompt.promptText, prompt.priority],
        );
      }
      const workflowIds: string[] = [];
      for (const workflow of workflows) {
        workflowIds.push(await insertDraftWorkflow(client, workflow, bundle.customerId, projectId, clientId, actor));
      }
      await client.query('COMMIT');
      return { siteId, workflowIds };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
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
    const prompts = await this.db.query(`SELECT id::text, prompt_text FROM seo_agent_geo_prompts WHERE site_id = $1::uuid AND active IS TRUE ORDER BY priority`, [siteId]);
    const entity = await this.db.query(`SELECT * FROM seo_agent_entity_profiles WHERE site_id = $1::uuid`, [siteId]);
    const pages = await this.db.query(`SELECT url, title, h1, text_excerpt, inlinks, is_orphan FROM seo_agent_pages WHERE site_id = $1::uuid`, [siteId]);
    return { site, seeds: seeds.rows, prompts: prompts.rows, entity: entity.rows[0] ?? null, pages: pages.rows };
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
  }): Promise<string> {
    const result = await this.db.query(
      `INSERT INTO seo_agent_items (
         customer_id, client_id, project_id, site_id, proposal_type, workflow_code, severity, title,
         payload_json, evidence_json, expires_at
       ) VALUES ($1::bigint, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)
       RETURNING id::text`,
      [
        input.customerId, input.clientId, input.projectId, input.siteId, input.proposalType, input.workflowCode,
        input.severity, input.title, JSON.stringify(input.payload), JSON.stringify(input.evidence), input.expiresAt,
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
    title: String(row.title),
    status: String(row.status),
    payload_json: (row.payload_json as Record<string, unknown>) ?? {},
    evidence_json: (row.evidence_json as Record<string, unknown>) ?? {},
    approval_id: row.approval_id ? String(row.approval_id) : null,
    expires_at: String(row.expires_at),
    decided_by: row.decided_by ? String(row.decided_by) : null,
    decided_at: row.decided_at ? String(row.decided_at) : null,
    decision_note: row.decision_note ? String(row.decision_note) : null,
    created_at: String(row.created_at),
  };
}
