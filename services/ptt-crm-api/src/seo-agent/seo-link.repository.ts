import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { evaluateBudget, BudgetCap, BudgetProvider } from '../automation-engine/budget-guard.util';
import { alertTitleSearchSql, foldVietnamese, normalizeAlertTitleQuery } from './seo-alert-search';
import { likeContains } from '../seo-common/seo-uat-consolidated';
import { severityGroup } from './seo-emit';

type Sql = Pool | PoolClient;

export interface LinkedItemInput {
  customerId: string;
  clientId: string | null;
  projectId: string | null;
  siteId: string | null;
  proposalType: string;
  workflowCode: string | null;
  severity: string;
  title: string;
  summary: string | null;
  payload: Record<string, unknown>;
  evidence: Record<string, unknown>;
  expiresAt: Date | null;
  kind: 'proposal' | 'alert' | 'report';
  runId: string | null;
  executionId: string | null;
  parentItemId: string | null;
  externalRef: string | null;
  nodeKey: string;
}

export interface DecideLinkedInput {
  itemId?: string | null;
  approvalId?: string | null;
  decision: 'approved' | 'rejected' | 'approved_partial';
  note: string | null;
  actor: string;
  selectedIds?: string[];
  excludedIds?: string[];
}

@Injectable()
export class SeoLinkRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  useQueryExecutor(executor: { query: Sql['query']; connect?: () => Promise<{ query: Sql['query']; release: () => void }> }): void {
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

  /** One proposal or report item and its approval, or an alert with no approval, in one transaction. */
  async insertLinkedItem(input: LinkedItemInput): Promise<{ itemId: string; approvalId: string | null }> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const needsDecision = input.kind === 'proposal' || input.kind === 'report';
      const inserted = await client.query(
        `INSERT INTO seo_agent_items (
           customer_id, client_id, project_id, site_id, proposal_type, workflow_code, severity, title,
           payload_json, evidence_json, expires_at, kind, status, summary, run_id, execution_id,
           parent_item_id, external_ref
         ) VALUES (
           $1::bigint, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11,
           $12, $13, $14, $15, $16::uuid, $17::uuid, $18
         ) RETURNING id::text`,
        [
          input.customerId, input.clientId, input.projectId, input.siteId, input.proposalType, input.workflowCode,
          input.severity, input.title, JSON.stringify(input.payload), JSON.stringify(input.evidence),
          needsDecision ? input.expiresAt : null, input.kind, input.kind === 'alert' ? 'open' : 'pending',
          input.summary, input.runId, input.executionId, input.parentItemId, input.externalRef,
        ],
      );
      const itemId = String(inserted.rows[0].id);
      let approvalId: string | null = null;
      if (needsDecision && input.executionId) {
        approvalId = await this.attachApproval(client, {
          itemId,
          executionId: input.executionId,
          nodeKey: input.nodeKey,
          customerId: input.customerId,
          projectId: input.projectId,
          title: input.title,
          summary: input.summary || '',
          expiresAt: input.expiresAt ?? new Date(Date.now() + 48 * 3600_000),
        });
      }
      await client.query(
        `INSERT INTO seo_agent_item_events (item_id, action, note, payload) VALUES ($1::uuid, 'created', 'agent', $2::jsonb)`,
        [itemId, JSON.stringify({ kind: input.kind })],
      );
      await client.query('COMMIT');
      return { itemId, approvalId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Creates the missing approval for a proposal or report. Alerts are skipped. */
  async ensureApproval(itemId: string, nodeKey: string): Promise<string | null> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `SELECT id::text, kind, approval_id::text, customer_id::text, project_id::text, execution_id::text,
                title, summary, expires_at
           FROM seo_agent_items WHERE id = $1::uuid FOR UPDATE`,
        [itemId],
      );
      const item = row.rows[0];
      if (!item || item.kind === 'alert' || !item.execution_id) {
        await client.query('COMMIT');
        return null;
      }
      if (item.approval_id) {
        await client.query('COMMIT');
        return String(item.approval_id);
      }
      const approvalId = await this.attachApproval(client, {
        itemId,
        executionId: String(item.execution_id),
        nodeKey,
        customerId: item.customer_id ? String(item.customer_id) : null,
        projectId: item.project_id ? String(item.project_id) : null,
        title: String(item.title),
        summary: item.summary ? String(item.summary) : '',
        expiresAt: item.expires_at ? new Date(String(item.expires_at)) : new Date(Date.now() + 48 * 3600_000),
      });
      await client.query('COMMIT');
      return approvalId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async itemKind(itemId: string): Promise<string | null> {
    const result = await this.db.query(`SELECT kind FROM seo_agent_items WHERE id = $1::uuid`, [itemId]);
    return result.rows[0]?.kind ? String(result.rows[0].kind) : null;
  }

  async decideLinked(input: DecideLinkedInput): Promise<{ itemId: string; approvalId: string | null; executionId: string | null; status: string; resumed: boolean; siteMutated: false }> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT id::text, kind, status, approval_id::text, execution_id::text, site_id::text, proposal_type, payload_json, expires_at
           FROM seo_agent_items
          WHERE ($1::uuid IS NOT NULL AND id = $1::uuid)
             OR ($2::uuid IS NOT NULL AND approval_id = $2::uuid)
          FOR UPDATE`,
        [input.itemId ?? null, input.approvalId ?? null],
      );
      const item = found.rows[0];
      if (!item) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      if (item.kind === 'alert') throw Object.assign(new Error('alert_not_decided'), { code: 'alert_not_decided' });
      if (item.status !== 'pending') throw Object.assign(new Error('item_not_pending'), { code: 'item_not_pending' });
      if (item.expires_at && new Date(String(item.expires_at)).getTime() <= Date.now()) {
        await this.markExpired(client, item);
        await this.syncExecution(client, item.execution_id ? String(item.execution_id) : null, String(item.id), 'expire');
        await client.query('COMMIT');
        return { itemId: String(item.id), approvalId: item.approval_id ? String(item.approval_id) : null, executionId: item.execution_id ? String(item.execution_id) : null, status: 'expired', resumed: false, siteMutated: false };
      }
      let action = input.decision === 'rejected' ? 'rejected' : 'approved';
      let status = input.decision === 'rejected' ? 'rejected' : 'approved';
      if (status === 'approved' && String(item.proposal_type) === 'internal_links' && (input.selectedIds || input.excludedIds)) {
        if (input.selectedIds && input.excludedIds) throw Object.assign(new Error('link_selection_conflict'), { code: 'link_selection_conflict' });
        const approved = await this.applyLinkSelection(client, String(item.id), String(item.site_id), item.payload_json as Record<string, unknown>, input.selectedIds, input.excludedIds);
        if (approved < 1) throw Object.assign(new Error('link_selection_empty'), { code: 'link_selection_empty' });
        action = 'approved_partial';
      }
      await client.query(
        `UPDATE seo_agent_items
            SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
          WHERE id = $1::uuid`,
        [item.id, status, input.actor, input.note],
      );
      if (item.approval_id) {
        await client.query(
          `UPDATE automation_approvals
              SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
            WHERE id = $1::uuid AND status = 'pending'`,
          [item.approval_id, status, input.actor, input.note],
        );
        await client.query(
          `INSERT INTO automation_approval_events (approval_id, action, actor, note) VALUES ($1::uuid, $2, $3, $4)`,
          [item.approval_id, action === 'approved_partial' ? 'approved' : action, input.actor, input.note],
        );
      }
      await client.query(
        `INSERT INTO seo_agent_item_events (item_id, action, actor, note, payload) VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
        [item.id, action, input.actor, input.note, JSON.stringify({ site_mutated: false })],
      );
      const resumed = await this.syncExecution(client, item.execution_id ? String(item.execution_id) : null, String(item.id), status === 'approved' ? 'resume' : 'cancel');
      await client.query('COMMIT');
      return { itemId: String(item.id), approvalId: item.approval_id ? String(item.approval_id) : null, executionId: item.execution_id ? String(item.execution_id) : null, status, resumed, siteMutated: false };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Expire due proposals and reports. notify=false skips expiring_notified_at so a list can expire without sending the 12h notice. */
  async expireTogether(options?: { notify?: boolean; itemId?: string | null }): Promise<{ expired: string[]; expiring: Array<{ id: string; title: string }> }> {
    const notify = options?.notify !== false;
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const due = await client.query(
        `UPDATE seo_agent_items i
            SET status = 'expired', decided_at = NOW(), decision_note = 'ttl'
          WHERE i.status = 'pending'
            AND i.kind IN ('proposal', 'report')
            AND i.expires_at IS NOT NULL
            AND i.expires_at <= NOW()
            AND ($1::uuid IS NULL OR i.id = $1::uuid)
          RETURNING i.id::text, i.approval_id::text, i.execution_id::text`,
        [options?.itemId ?? null],
      );
      for (const row of due.rows) {
        await this.markExpired(client, row);
        await this.syncExecution(client, row.execution_id ? String(row.execution_id) : null, String(row.id), 'expire');
      }
      const soon = notify
        ? await client.query(
          `UPDATE seo_agent_items
              SET expiring_notified_at = NOW()
            WHERE status = 'pending'
              AND kind IN ('proposal', 'report')
              AND expires_at IS NOT NULL
              AND expires_at > NOW()
              AND expires_at <= NOW() + INTERVAL '12 hours'
              AND expiring_notified_at IS NULL
            RETURNING id::text, title`,
        )
        : { rows: [] as Array<Record<string, unknown>> };
      await client.query('COMMIT');
      return {
        expired: due.rows.map((row) => String(row.id)),
        expiring: soon.rows.map((row) => ({ id: String(row.id), title: String(row.title) })),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async reserve(input: {
    executionId: string | null;
    nodeKey: string;
    provider: BudgetProvider;
    costUsd: number;
    customerId: string | null;
    projectId: string | null;
    caps: BudgetCap[];
  }): Promise<{ allow: boolean; warn: boolean; ledgerId: string | null; reason?: string }> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const day = budgetLockDay();
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${input.provider}|${day}`]);
      if (input.customerId) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${input.provider}|customer|${input.customerId}|${day}`]);
      }
      if (input.projectId) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${input.provider}|project|${input.projectId}|${day}`]);
      }
      const spend = await this.spendInTx(client, input.provider, input.customerId, input.projectId);
      const decision = evaluateBudget({
        provider: input.provider,
        costUsd: input.costUsd,
        customerId: input.customerId,
        projectId: input.projectId,
        caps: input.caps,
        spend,
      });
      if (!decision.allow || input.costUsd <= 0) {
        await client.query('COMMIT');
        return { allow: decision.allow, warn: decision.allow ? decision.warn : false, ledgerId: null, reason: decision.allow ? undefined : decision.reason };
      }
      const inserted = await client.query(
        `INSERT INTO automation_cost_ledger (execution_id, node_key, provider, units, cost_usd, customer_id, project_id, state, reserved_usd)
         VALUES ($1::uuid, $2, $3, 1, $4, $5::bigint, $6::uuid, 'reserved', $4)
         RETURNING id::text`,
        [input.executionId, input.nodeKey, input.provider, input.costUsd, input.customerId, input.projectId],
      );
      await client.query('COMMIT');
      return { allow: true, warn: decision.warn, ledgerId: String(inserted.rows[0].id) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** A run whose estimate was 0 still records a positive actual, so the cap sees it. */
  async recordFinal(input: { executionId: string; nodeKey: string; provider: string; costUsd: number; customerId: string | null; projectId: string | null }): Promise<void> {
    if (!(input.costUsd > 0)) return;
    await this.db.query(
      `INSERT INTO automation_cost_ledger (execution_id, node_key, provider, units, cost_usd, customer_id, project_id, state, reserved_usd)
       VALUES ($1::uuid, $2, $3, 1, $4, $5::bigint, $6::uuid, 'final', $4)`,
      [input.executionId, input.nodeKey, input.provider, input.costUsd, input.customerId, input.projectId],
    );
  }

  async settle(ledgerId: string, costUsd: number): Promise<void> {
    await this.db.query(
      `UPDATE automation_cost_ledger SET state = 'final', cost_usd = $2, reserved_usd = COALESCE(reserved_usd, $2) WHERE id = $1::uuid`,
      [ledgerId, costUsd],
    );
  }

  async release(ledgerId: string): Promise<void> {
    await this.db.query(
      `UPDATE automation_cost_ledger SET state = 'released', cost_usd = 0 WHERE id = $1::uuid`,
      [ledgerId],
    );
  }

  async alertExists(siteId: string | null, fingerprint: string): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1 FROM seo_agent_items
        WHERE kind = 'alert' AND payload_json->>'fingerprint' = $2
          AND ($1::uuid IS NULL OR site_id = $1::uuid)
        LIMIT 1`,
      [siteId, fingerprint],
    );
    return Boolean(result.rows[0]);
  }

  async listWaitingBudget(): Promise<Array<{ id: string; customerId: string | null; projectId: string | null; provider: string; costUsd: number }>> {
    const result = await this.db.query(
      `SELECT e.id::text, e.customer_id::text, e.project_id::text,
              COALESCE(s.output_json->>'provider', s.output_json->'output'->>'provider', 'openai') AS provider,
              COALESCE((s.output_json->>'cost_usd')::float, 0.01) AS cost
         FROM automation_workflow_executions e
         LEFT JOIN LATERAL (
           SELECT output_json FROM automation_execution_steps
            WHERE execution_id = e.id AND status = 'waiting_budget'
            ORDER BY started_at DESC LIMIT 1
         ) s ON TRUE
        WHERE e.status = 'waiting_budget'`,
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      customerId: row.customer_id ? String(row.customer_id) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      provider: String(row.provider || 'openai'),
      costUsd: Number(row.cost ?? 0.01),
    }));
  }

  async listItems(input: {
    clientIds: string[] | null;
    tab?: string | null;
    kind?: string | null;
    status?: string | null;
    siteId?: string | null;
    customerId?: string | null;
    projectId?: string | null;
    seoProjectId?: string | null;
    proposalType?: string | null;
    severityGroup?: string | null;
    from?: string | null;
    to?: string | null;
    q?: string | null;
    sort?: string | null;
    limit: number;
    offset: number;
  }): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
    const where: string[] = ['($1::uuid[] IS NULL OR i.client_id = ANY($1::uuid[]))'];
    const params: unknown[] = [input.clientIds];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      where.push(clause.replace('$?', `$${params.length}`));
    };
    if (input.tab === 'pending') where.push(`i.kind = 'proposal' AND i.status = 'pending'`);
    else if (input.tab === 'alerts') where.push(`i.kind = 'alert'`);
    else if (input.tab === 'reports') where.push(`i.kind = 'report'`);
    else if (input.tab === 'done') where.push(`i.status IN ('approved', 'rejected', 'expired')`);
    if (input.kind) add('i.kind = $?', input.kind);
    if (input.status) add('i.status = $?', input.status);
    if (input.siteId) add('i.site_id = $?::uuid', input.siteId);
    if (input.customerId) add('i.customer_id = $?::bigint', input.customerId);
    if (input.projectId) add('i.project_id = $?::uuid', input.projectId);
    if (input.seoProjectId) add('s.seo_project_id = $?::bigint', input.seoProjectId);
    if (input.proposalType) add('i.proposal_type = $?', input.proposalType);
    if (input.severityGroup === 'critical') where.push(`i.severity = 'critical'`);
    else if (input.severityGroup === 'warning') where.push(`i.severity IN ('high', 'medium')`);
    else if (input.severityGroup === 'info') where.push(`i.severity IN ('low', 'info')`);
    if (input.from) add(`i.created_at >= (($?::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`, input.from);
    if (input.to) add(`i.created_at < (($?::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`, input.to);
    if (input.q) {
      const normalized = normalizeAlertTitleQuery(input.q);
      params.push(likeContains(normalized));
      const likeIndex = params.length;
      params.push(likeContains(foldVietnamese(normalized)));
      const foldedIndex = params.length;
      where.push(alertTitleSearchSql(likeIndex, foldedIndex));
    }
    const order = input.sort === 'expires_asc' ? 'i.expires_at ASC NULLS LAST' : 'i.created_at DESC';
    const listed = where.join(' AND ');
    const total = await this.db.query(
      `SELECT COUNT(*)::int AS n FROM seo_agent_items i LEFT JOIN seo_agent_sites s ON s.id = i.site_id WHERE ${listed}`,
      params,
    );
    params.push(input.limit, input.offset);
    const rows = await this.db.query(
      `SELECT i.id::text, i.external_ref, i.kind, i.customer_id::text, i.client_id::text, i.project_id::text, i.site_id::text,
              s.customer_id::text AS site_customer_id, s.domain, s.project_name, s.seo_project_id::text AS seo_project_id,
              i.proposal_type, i.workflow_code, i.severity, i.title, i.summary, i.status,
              CASE WHEN i.severity = 'critical' THEN 'critical' WHEN i.severity IN ('high', 'medium') THEN 'warning' ELSE 'info' END AS severity_group,
              i.payload_json, i.evidence_json, i.approval_id::text, i.parent_item_id::text, i.expires_at, i.decided_by,
              i.decided_at, i.decision_note, i.created_at
         FROM seo_agent_items i
         LEFT JOIN seo_agent_sites s ON s.id = i.site_id
        WHERE ${listed}
        ORDER BY ${order}
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { total: Number(total.rows[0]?.n ?? 0), rows: rows.rows.map((row) => presentItem(row)) };
  }

  async itemCounts(clientIds: string[] | null, filter?: { siteId?: string | null; customerId?: string | null; projectId?: string | null; seoProjectId?: string | null }): Promise<Record<string, unknown>> {
    const where = ['($1::uuid[] IS NULL OR i.client_id = ANY($1::uuid[]))'];
    const params: unknown[] = [clientIds];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      where.push(clause.replace('$?', `$${params.length}`));
    };
    if (filter?.siteId) add('i.site_id = $?::uuid', filter.siteId);
    if (filter?.customerId) add('i.customer_id = $?::bigint', filter.customerId);
    if (filter?.projectId) add('i.project_id = $?::uuid', filter.projectId);
    if (filter?.seoProjectId) add('s.seo_project_id = $?::bigint', filter.seoProjectId);
    const base = where.join(' AND ');
    const from = `seo_agent_items i LEFT JOIN seo_agent_sites s ON s.id = i.site_id`;
    const pending = await this.db.query(
      `SELECT i.proposal_type, COUNT(*)::int AS n FROM ${from} WHERE ${base} AND i.kind = 'proposal' AND i.status = 'pending' GROUP BY i.proposal_type`,
      params,
    );
    const byType: Record<string, number> = { content_brief: 0, schema_jsonld: 0, content_draft: 0, internal_links: 0, technical_fix: 0, onpage: 0, keyword_cluster: 0 };
    let pendingTotal = 0;
    for (const row of pending.rows) {
      byType[String(row.proposal_type)] = Number(row.n);
      pendingTotal += Number(row.n);
    }
    const soon = await this.db.query(
      `SELECT COUNT(*)::int AS n FROM ${from} WHERE ${base} AND i.kind = 'proposal' AND i.status = 'pending' AND i.expires_at IS NOT NULL AND i.expires_at <= NOW() + INTERVAL '12 hours' AND i.expires_at > NOW()`,
      params,
    );
    const critical = await this.db.query(
      `SELECT
         COUNT(*) FILTER (WHERE i.severity = 'critical')::int AS critical,
         COUNT(*) FILTER (WHERE i.severity IN ('high', 'medium'))::int AS warning
         FROM ${from}
        WHERE ${base} AND i.kind = 'alert' AND i.created_at >= NOW() - INTERVAL '7 days'`,
      params,
    );
    const decided = await this.db.query(
      `SELECT i.status, COUNT(*)::int AS n FROM ${from}
        WHERE ${base} AND i.status IN ('approved', 'rejected', 'expired')
          AND i.decided_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'
        GROUP BY i.status`,
      params,
    );
    const tabs = await this.db.query(
      `SELECT
         COUNT(*) FILTER (WHERE i.kind = 'proposal' AND i.status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE i.kind = 'alert')::int AS alerts,
         COUNT(*) FILTER (WHERE i.kind = 'report')::int AS reports,
         COUNT(*) FILTER (WHERE i.status IN ('approved', 'rejected', 'expired'))::int AS done
         FROM ${from} WHERE ${base}`,
      params,
    );
    const month: Record<string, number> = { approved: 0, rejected: 0, expired: 0 };
    for (const row of decided.rows) month[String(row.status)] = Number(row.n);
    return {
      pending: { total: pendingTotal, by_type: byType },
      expiring_soon: { count: Number(soon.rows[0]?.n ?? 0) },
      critical_7d: { count: Number(critical.rows[0]?.critical ?? 0), warning_count: Number(critical.rows[0]?.warning ?? 0) },
      decided_month: month,
      tabs: tabs.rows[0] ?? { pending: 0, alerts: 0, reports: 0, done: 0 },
    };
  }

  async listEvents(itemId: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query(
      `SELECT id::text, action, actor, note, created_at, payload FROM seo_agent_item_events WHERE item_id = $1::uuid ORDER BY created_at`,
      [itemId],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      action: String(row.action),
      actor: row.actor ? String(row.actor) : null,
      note: row.note ? String(row.note) : null,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      payload: row.payload ?? {},
    }));
  }

  async listLinks(itemId: string, limit: number, offset: number, q: string): Promise<{ rows: Array<Record<string, unknown>>; total: number; selectedTotal: number; targetPages: number }> {
    const like = likeContains(q);
    const total = await this.db.query(
      `SELECT COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE status = 'approved')::int AS selected,
              COUNT(DISTINCT target_url)::int AS targets
         FROM seo_agent_internal_link_suggestions
        WHERE item_id = $1::uuid AND ($2 = '' OR target_url ILIKE $3 ESCAPE '\\' OR source_url ILIKE $3 ESCAPE '\\' OR COALESCE(anchor_text, '') ILIKE $3 ESCAPE '\\')`,
      [itemId, q, like],
    );
    const rows = await this.db.query(
      `SELECT id::text, target_url, source_url, anchor_text, relevance, selected, status,
              COUNT(*) OVER (PARTITION BY target_url) > 1 AS same_target
         FROM seo_agent_internal_link_suggestions
        WHERE item_id = $1::uuid AND ($2 = '' OR target_url ILIKE $3 ESCAPE '\\' OR source_url ILIKE $3 ESCAPE '\\' OR COALESCE(anchor_text, '') ILIKE $3 ESCAPE '\\')
        ORDER BY relevance DESC NULLS LAST
        LIMIT $4 OFFSET $5`,
      [itemId, q, like, limit, offset],
    );
    return {
      total: Number(total.rows[0]?.n ?? 0),
      selectedTotal: Number(total.rows[0]?.selected ?? 0),
      targetPages: Number(total.rows[0]?.targets ?? 0),
      rows: rows.rows.map((row) => ({
        id: String(row.id),
        target_url: String(row.target_url),
        source_url: String(row.source_url),
        anchor_text: row.anchor_text ? String(row.anchor_text) : null,
        relevance: row.relevance == null ? null : Number(row.relevance),
        selected: row.selected === true,
        status: String(row.status),
        same_target: row.same_target === true,
      })),
    };
  }

  async markRequeued(executionId: string): Promise<void> {
    await this.db.query(
      `UPDATE automation_workflow_executions
          SET status = 'pending', error_message = NULL, updated_at = NOW()
        WHERE id = $1::uuid AND status = 'waiting_budget'`,
      [executionId],
    );
  }

  private async markExpired(client: Sql, row: Record<string, unknown>): Promise<void> {
    await client.query(
      `UPDATE seo_agent_items SET status = 'expired', decided_at = NOW(), decision_note = 'ttl' WHERE id = $1::uuid AND status = 'pending'`,
      [row.id],
    );
    if (row.approval_id) {
      await client.query(
        `UPDATE automation_approvals SET status = 'expired', decided_at = NOW(), decision_note = 'ttl' WHERE id = $1::uuid AND status = 'pending'`,
        [row.approval_id],
      );
      await client.query(
        `INSERT INTO automation_approval_events (approval_id, action, note) VALUES ($1::uuid, 'expired', 'ttl')`,
        [row.approval_id],
      );
    }
    await client.query(
      `INSERT INTO seo_agent_item_events (item_id, action, note) VALUES ($1::uuid, 'expired', 'ttl')`,
      [row.id],
    );
  }

  /** Resume only a waiting execution whose other proposals are already decided. Cancel or expire only an execution that has not finished. */
  private async syncExecution(client: Sql, executionId: string | null, itemId: string, mode: 'resume' | 'cancel' | 'expire'): Promise<boolean> {
    if (!executionId) return false;
    const locked = await client.query(
      `SELECT status FROM automation_workflow_executions WHERE id = $1::uuid FOR UPDATE`,
      [executionId],
    );
    const status = locked.rows[0] ? String(locked.rows[0].status) : '';
    if (!status || status === 'succeeded' || status === 'failed' || status === 'cancelled') return false;
    const others = await client.query(
      `SELECT COUNT(*)::int AS n FROM seo_agent_items
        WHERE execution_id = $1::uuid AND id <> $2::uuid AND status = 'pending' AND kind IN ('proposal', 'report')`,
      [executionId, itemId],
    );
    const pending = Number(others.rows[0]?.n ?? 0);
    if (mode === 'resume') {
      if (status !== 'waiting' || pending > 0) return false;
      await client.query(
        `UPDATE automation_workflow_executions
            SET status = 'pending', error_message = NULL, updated_at = NOW()
          WHERE id = $1::uuid AND status = 'waiting'`,
        [executionId],
      );
      return true;
    }
    if (mode === 'expire' && pending > 0) return false;
    const updated = await client.query(
      `UPDATE automation_workflow_executions
          SET status = 'cancelled', error_message = $2, ended_at = NOW(), updated_at = NOW()
        WHERE id = $1::uuid AND status NOT IN ('succeeded', 'failed', 'cancelled')
        RETURNING id`,
      [executionId, mode === 'expire' ? 'approval_expired' : 'approval_rejected'],
    );
    if (mode === 'cancel' && updated.rows.length) {
      const siblings = await client.query(
        `UPDATE seo_agent_items
            SET status = 'rejected', decided_by = 'system', decided_at = NOW(), decision_note = 'sibling_rejected'
          WHERE execution_id = $1::uuid AND id <> $2::uuid AND status = 'pending' AND kind IN ('proposal', 'report')
          RETURNING id::text, approval_id::text`,
        [executionId, itemId],
      );
      for (const row of siblings.rows) {
        if (row.approval_id) {
          await client.query(
            `UPDATE automation_approvals SET status = 'rejected', decided_by = 'system', decided_at = NOW(), decision_note = 'sibling_rejected' WHERE id = $1::uuid AND status = 'pending'`,
            [row.approval_id],
          );
          await client.query(
            `INSERT INTO automation_approval_events (approval_id, action, note) VALUES ($1::uuid, 'rejected', 'sibling_rejected')`,
            [row.approval_id],
          );
        }
        await client.query(
          `INSERT INTO seo_agent_item_events (item_id, action, note) VALUES ($1::uuid, 'rejected', 'sibling_rejected')`,
          [row.id],
        );
      }
    }
    return false;
  }

  private async attachApproval(client: Sql, input: {
    itemId: string;
    executionId: string;
    nodeKey: string;
    customerId: string | null;
    projectId: string | null;
    title: string;
    summary: string;
    expiresAt: Date;
  }): Promise<string> {
    const approval = await client.query(
      `INSERT INTO automation_approvals (
         execution_id, node_key, customer_id, project_id, title, summary, payload_json, expires_at
       ) VALUES ($1::uuid, $2, $3::bigint, $4::uuid, $5, $6, $7::jsonb, $8)
       RETURNING id::text`,
      [input.executionId, input.nodeKey, input.customerId, input.projectId, input.title, input.summary, JSON.stringify({ seo_item_id: input.itemId }), input.expiresAt],
    );
    const approvalId = String(approval.rows[0].id);
    await client.query(`UPDATE seo_agent_items SET approval_id = $2::uuid WHERE id = $1::uuid`, [input.itemId, approvalId]);
    return approvalId;
  }

  private async applyLinkSelection(client: Sql, itemId: string, siteId: string, payload: Record<string, unknown>, selectedIds?: string[], excludedIds?: string[]): Promise<number> {
    const runId = payload.run_id ? String(payload.run_id) : null;
    await client.query(
      `UPDATE seo_agent_internal_link_suggestions SET item_id = $1::uuid
        WHERE site_id = $2::uuid AND ($3::text IS NULL OR run_id = $3) AND item_id IS NULL`,
      [itemId, siteId, runId],
    );
    if (selectedIds) {
      await client.query(
        `UPDATE seo_agent_internal_link_suggestions
            SET status = CASE WHEN id::text = ANY($2::text[]) THEN 'approved' ELSE 'rejected' END,
                selected = id::text = ANY($2::text[])
          WHERE item_id = $1::uuid`,
        [itemId, selectedIds],
      );
    } else {
      await client.query(
        `UPDATE seo_agent_internal_link_suggestions
            SET status = CASE WHEN id::text = ANY($2::text[]) THEN 'rejected' ELSE 'approved' END,
                selected = NOT (id::text = ANY($2::text[]))
          WHERE item_id = $1::uuid`,
        [itemId, excludedIds ?? []],
      );
    }
    const count = await client.query(
      `SELECT COUNT(*)::int AS n FROM seo_agent_internal_link_suggestions WHERE item_id = $1::uuid AND status = 'approved'`,
      [itemId],
    );
    return Number(count.rows[0]?.n ?? 0);
  }

  async openaiSpend(): Promise<{ dailyUsd: number; monthlyUsd: number }> {
    const spend = await this.spendInTx(this.db, 'openai', null, null);
    return spend.global;
  }

  async recordAiBudgetEvent(input: { periodKind: string; periodKey: string; threshold: string; spendUsd: number }): Promise<boolean> {
    try {
      const inserted = await this.db.query(
        `INSERT INTO seo_aeo.seo_ai_budget_events (period_kind, period_key, threshold, spend_usd)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (period_kind, period_key, threshold) DO NOTHING
         RETURNING id`,
        [input.periodKind, input.periodKey, input.threshold, input.spendUsd],
      );
      return Boolean(inserted.rows[0]);
    } catch {
      return true;
    }
  }

  private async spendInTx(client: Sql, provider: string, customerId: string | null, projectId: string | null): Promise<{ global: { dailyUsd: number; monthlyUsd: number }; customer: { dailyUsd: number; monthlyUsd: number } | null; project: { dailyUsd: number; monthlyUsd: number } | null }> {
    const read = async (scope: string, scopeCustomer: string | null, scopeProject: string | null) => {
      const result = await client.query(
        `SELECT
           COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'), 0)::float AS daily,
           COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'), 0)::float AS monthly
           FROM automation_cost_ledger
          WHERE COALESCE(state, 'final') <> 'released'
            AND (provider = $1 OR $1 = 'all')
            AND (
              $2 = 'global'
              OR ($2 = 'customer' AND customer_id = $3::bigint)
              OR ($2 = 'project' AND project_id = $4::uuid)
            )`,
        [provider, scope, scopeCustomer, scopeProject],
      );
      return { dailyUsd: Number(result.rows[0]?.daily ?? 0), monthlyUsd: Number(result.rows[0]?.monthly ?? 0) };
    };
    return {
      global: await read('global', null, null),
      customer: customerId ? await read('customer', customerId, null) : null,
      project: projectId ? await read('project', null, projectId) : null,
    };
  }
}

export function budgetLockDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function presentItem(row: Record<string, unknown>): Record<string, unknown> {
  const severity = String(row.severity ?? 'info');
  const expires = row.expires_at ? new Date(String(row.expires_at)) : null;
  const seconds = expires && !Number.isNaN(expires.getTime()) ? Math.round((expires.getTime() - Date.now()) / 1000) : null;
  return {
    id: String(row.id),
    external_ref: row.external_ref ? String(row.external_ref) : null,
    kind: String(row.kind ?? 'proposal'),
    proposal_type: String(row.proposal_type),
    workflow_code: row.workflow_code ? String(row.workflow_code) : null,
    severity,
    severity_group: row.severity_group ? String(row.severity_group) : severityGroup(severity),
    title: String(row.title ?? ''),
    summary: row.summary == null ? null : String(row.summary),
    status: String(row.status),
    site: row.site_id ? { id: String(row.site_id), domain: row.domain ? String(row.domain) : null, project_name: row.project_name ? String(row.project_name) : null } : null,
    customer_id: row.customer_id ? String(row.customer_id) : null,
    client_id: row.client_id ? String(row.client_id) : null,
    project_id: row.project_id ? String(row.project_id) : null,
    seo_project_id: row.seo_project_id ? String(row.seo_project_id) : null,
    site_customer_id: row.site_customer_id ? String(row.site_customer_id) : null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
    expires_at: expires ? expires.toISOString() : null,
    seconds_to_expiry: seconds,
    decided_by: row.decided_by ? String(row.decided_by) : null,
    decided_at: row.decided_at ? String(row.decided_at) : null,
    decision_note: row.decision_note ? String(row.decision_note) : null,
    approval_id: row.approval_id ? String(row.approval_id) : null,
    parent_item_id: row.parent_item_id ? String(row.parent_item_id) : null,
    payload: (row.payload_json as Record<string, unknown>) ?? {},
    payload_json: (row.payload_json as Record<string, unknown>) ?? {},
    evidence_json: (row.evidence_json as Record<string, unknown>) ?? {},
    domain: row.domain ? String(row.domain) : null,
  };
}
