import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { AutomationWorkflowNodeRecord, AutomationWorkflowRecord } from '../automation-workflows/automation-workflows.types';
import { automationApproverSql } from './automation-approver.util';
import { queueStartAfterSeconds } from './engine-policy.util';

export const AUTOMATION_QUEUE = 'automation-run';
export const DEFAULT_APPROVAL_TTL_HOURS = 48;

export interface EngineExecutionRow {
  id: string;
  workflow_id: string;
  client_id: string | null;
  customer_id: string | null;
  project_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  status: string;
  idempotency_key: string | null;
  current_node_key: string | null;
  context_json: Record<string, unknown>;
  error_message: string | null;
}

export interface EngineStepRow {
  id: string;
  node_key: string;
  node_type: string;
  attempt: number;
  status: string;
  input_json: Record<string, unknown>;
  output_json: Record<string, unknown>;
  error_message: string | null;
  cost_usd: number | null;
  started_at: string;
  ended_at: string | null;
}

@Injectable()
export class AutomationEngineRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  /** Lets an integration test run the real SQL against PGlite without a TCP database. */
  useQueryExecutor(executor: {
    query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
    connect?: () => Promise<{ query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>; release: () => void }>;
  }): void {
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

  async listActiveEventWorkflows(eventName: string): Promise<AutomationWorkflowRecord[]> {
    const result = await this.db.query(
      `SELECT id::text, client_id::text, customer_id::text, project_id::text, name, trigger_type,
              status, version, definition_json, created_by, created_at, updated_at
         FROM automation_workflows
        WHERE status = 'active' AND trigger_type = 'event'
          AND COALESCE(definition_json->>'trigger_event', 'lead.created') = $1`,
      [eventName],
    );
    return result.rows.map(mapWorkflow);
  }

  async listActiveSchedules(): Promise<AutomationWorkflowRecord[]> {
    const result = await this.db.query(
      `SELECT id::text, client_id::text, customer_id::text, project_id::text, name, trigger_type,
              status, version, definition_json, created_by, created_at, updated_at
         FROM automation_workflows
        WHERE status = 'active' AND trigger_type = 'schedule'`,
    );
    return result.rows.map(mapWorkflow);
  }

  async findWorkflow(id: string): Promise<(AutomationWorkflowRecord & { webhook_secret_enc: string | null }) | null> {
    const result = await this.db.query(
      `SELECT id::text, client_id::text, customer_id::text, project_id::text, name, trigger_type,
              status, version, definition_json, created_by, created_at, updated_at, webhook_secret_enc
         FROM automation_workflows WHERE id = $1::uuid`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { ...mapWorkflow(row), webhook_secret_enc: (row.webhook_secret_enc as string | null) ?? null };
  }

  async insertExecution(input: {
    workflowId: string;
    clientId: string | null;
    customerId: string | null;
    projectId: string | null;
    entityType: string | null;
    entityId: string | null;
    idempotencyKey: string;
    context: Record<string, unknown>;
  }): Promise<{ row: EngineExecutionRow | null; created: boolean }> {
    const inserted = await this.db.query(
      `INSERT INTO automation_workflow_executions (
         workflow_id, client_id, customer_id, project_id, entity_type, entity_id,
         status, idempotency_key, context_json
       ) VALUES ($1::uuid, $2::uuid, $3::bigint, $4::uuid, $5, $6, 'pending', $7, $8::jsonb)
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id::text`,
      [
        input.workflowId,
        input.clientId,
        input.customerId,
        input.projectId,
        input.entityType,
        input.entityId,
        input.idempotencyKey,
        JSON.stringify(input.context),
      ],
    );
    if (inserted.rows[0]?.id) {
      const row = await this.getExecution(String(inserted.rows[0].id));
      return { row, created: true };
    }
    const existing = await this.db.query(
      `SELECT id::text FROM automation_workflow_executions WHERE idempotency_key = $1`,
      [input.idempotencyKey],
    );
    const row = existing.rows[0]?.id ? await this.getExecution(String(existing.rows[0].id)) : null;
    return { row, created: false };
  }

  async getExecution(id: string): Promise<EngineExecutionRow | null> {
    const result = await this.db.query(
      `SELECT id::text, workflow_id::text, client_id::text, customer_id::text, project_id::text,
              entity_type, entity_id, status, idempotency_key, current_node_key, context_json, error_message
         FROM automation_workflow_executions WHERE id = $1::uuid`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      workflow_id: String(row.workflow_id),
      client_id: (row.client_id as string | null) ?? null,
      customer_id: row.customer_id == null ? null : String(row.customer_id),
      project_id: (row.project_id as string | null) ?? null,
      entity_type: (row.entity_type as string | null) ?? null,
      entity_id: row.entity_id == null ? null : String(row.entity_id),
      status: String(row.status),
      idempotency_key: (row.idempotency_key as string | null) ?? null,
      current_node_key: (row.current_node_key as string | null) ?? null,
      context_json: (row.context_json as Record<string, unknown>) ?? {},
      error_message: (row.error_message as string | null) ?? null,
    };
  }

  async listSteps(executionId: string): Promise<EngineStepRow[]> {
    const result = await this.db.query(
      `SELECT id::text, node_key, node_type, attempt, status, input_json, output_json,
              error_message, cost_usd, started_at, ended_at
         FROM automation_execution_steps
        WHERE execution_id = $1::uuid
        ORDER BY started_at ASC, attempt ASC`,
      [executionId],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      node_key: String(row.node_key),
      node_type: String(row.node_type),
      attempt: Number(row.attempt),
      status: String(row.status),
      input_json: (row.input_json as Record<string, unknown>) ?? {},
      output_json: (row.output_json as Record<string, unknown>) ?? {},
      error_message: (row.error_message as string | null) ?? null,
      cost_usd: row.cost_usd == null ? null : Number(row.cost_usd),
      started_at: String(row.started_at),
      ended_at: row.ended_at == null ? null : String(row.ended_at),
    }));
  }

  async countRunning(customerId: string | null, workflowId: string): Promise<number> {
    const result = await this.db.query(
      `SELECT COUNT(*)::int AS n
         FROM automation_workflow_executions
        WHERE workflow_id = $1::uuid
          AND status IN ('running', 'waiting')
          AND (($2::bigint IS NULL AND customer_id IS NULL) OR customer_id = $2::bigint)`,
      [workflowId, customerId],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  async markExecution(id: string, patch: {
    status?: string;
    currentNodeKey?: string | null;
    error?: string | null;
    started?: boolean;
    ended?: boolean;
    context?: Record<string, unknown> | null;
  }): Promise<void> {
    await this.db.query(
      `UPDATE automation_workflow_executions
          SET status = COALESCE($2, status),
              current_node_key = COALESCE($3, current_node_key),
              error_message = COALESCE($4, error_message),
              started_at = CASE WHEN $5::bool THEN COALESCE(started_at, NOW()) ELSE started_at END,
              ended_at = CASE WHEN $6::bool THEN NOW() ELSE ended_at END,
              context_json = COALESCE($7::jsonb, context_json),
              updated_at = NOW()
        WHERE id = $1::uuid`,
      [
        id,
        patch.status ?? null,
        patch.currentNodeKey ?? null,
        patch.error ?? null,
        Boolean(patch.started),
        Boolean(patch.ended),
        patch.context ? JSON.stringify(patch.context) : null,
      ],
    );
  }

  async insertStep(input: {
    executionId: string;
    nodeKey: string;
    nodeType: string;
    attempt: number;
    status: string;
    input: Record<string, unknown>;
    output: Record<string, unknown>;
    error?: string | null;
    costUsd?: number | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO automation_execution_steps (
         execution_id, node_key, node_type, attempt, status, input_json, output_json, error_message, cost_usd, ended_at
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, NOW())`,
      [
        input.executionId,
        input.nodeKey,
        input.nodeType,
        input.attempt,
        input.status,
        JSON.stringify(input.input),
        JSON.stringify(input.output),
        input.error ?? null,
        input.costUsd ?? null,
      ],
    );
  }

  async nextAttempt(executionId: string, nodeKey: string): Promise<number> {
    const result = await this.db.query(
      `SELECT COALESCE(MAX(attempt), 0)::int AS n
         FROM automation_execution_steps
        WHERE execution_id = $1::uuid AND node_key = $2`,
      [executionId, nodeKey],
    );
    return Number(result.rows[0]?.n ?? 0) + 1;
  }

  async listNodes(workflowId: string): Promise<AutomationWorkflowNodeRecord[]> {
    const result = await this.db.query(
      `SELECT id::text, workflow_id::text, node_key, node_type, config_json, next_node_key, sort_order, created_at
         FROM automation_workflow_nodes
        WHERE workflow_id = $1::uuid
        ORDER BY sort_order ASC, node_key ASC`,
      [workflowId],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      workflow_id: String(row.workflow_id),
      node_key: String(row.node_key),
      node_type: String(row.node_type) as AutomationWorkflowNodeRecord['node_type'],
      config_json: (row.config_json as Record<string, unknown>) ?? {},
      next_node_key: (row.next_node_key as string | null) ?? null,
      sort_order: Number(row.sort_order ?? 0),
      created_at: String(row.created_at ?? ''),
    }));
  }

  async updateLeadField(leadId: string, field: 'source' | 'channel', value: string): Promise<number> {
    const column = field === 'source' ? 'source' : 'channel';
    const result = await this.db.query(
      `UPDATE crm_leads SET ${column} = $2, updated_at = NOW() WHERE sqlite_lead_id = $1::bigint`,
      [leadId, value],
    );
    return result.rowCount ?? 0;
  }

  async approvalTtlHours(): Promise<number> {
    const result = await this.db.query(
      `SELECT value_json->>'hours' AS hours FROM automation_settings WHERE key = 'approval_ttl_hours'`,
    );
    const hours = Number(result.rows[0]?.hours);
    return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_APPROVAL_TTL_HOURS;
  }

  async setApprovalTtlHours(hours: number, actor: string): Promise<void> {
    await this.db.query(
      `INSERT INTO automation_settings (key, value_json, updated_by, updated_at)
       VALUES ('approval_ttl_hours', jsonb_build_object('hours', $1::int), $2, NOW())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [hours, actor],
    );
  }

  async approverUserIds(): Promise<string[]> {
    const result = await this.db.query(
      `SELECT u.id::text AS id
         FROM staff_users u
         JOIN crm_positions p ON p.id = u.position_id
        WHERE u.active IS TRUE
          AND ${automationApproverSql('p.code')}`,
    );
    return result.rows.map((row) => String(row.id));
  }

  async pgbossReady(): Promise<boolean> {
    const schema = await this.db.query(
      `SELECT 1 FROM information_schema.schemata WHERE schema_name = 'pgboss'`,
    );
    if (!schema.rowCount) return false;
    const queue = await this.db.query(`SELECT 1 FROM pgboss.queue WHERE name = $1`, [AUTOMATION_QUEUE]);
    return Boolean(queue.rowCount);
  }

  async enqueue(executionId: string, delaySeconds = 0): Promise<{ queued: boolean; reason?: string }> {
    if (!(await this.pgbossReady())) return { queued: false, reason: 'pgboss_not_ready' };
    await this.db.query(
      `INSERT INTO pgboss.job (name, data, start_after, retry_limit, retry_delay, retry_backoff)
       VALUES ($1, $2::jsonb, NOW() + ($3::int * INTERVAL '1 second'), 2, 30, true)`,
      [AUTOMATION_QUEUE, JSON.stringify({ executionId }), queueStartAfterSeconds(delaySeconds)],
    );
    return { queued: true };
  }

  async insertApproval(input: {
    executionId: string;
    nodeKey: string;
    customerId: string | null;
    projectId: string | null;
    title: string;
    summary: string;
    payload: Record<string, unknown>;
    requestedBy: string | null;
    expiresAt: Date;
  }): Promise<string> {
    const result = await this.db.query(
      `INSERT INTO automation_approvals (
         execution_id, node_key, customer_id, project_id, title, summary, payload_json,
         requested_by, expires_at
       ) VALUES ($1::uuid, $2, $3::bigint, $4::uuid, $5, $6, $7::jsonb, $8, $9)
       RETURNING id::text`,
      [
        input.executionId,
        input.nodeKey,
        input.customerId,
        input.projectId,
        input.title,
        input.summary,
        JSON.stringify(input.payload),
        input.requestedBy,
        input.expiresAt.toISOString(),
      ],
    );
    const id = String(result.rows[0].id);
    await this.db.query(
      `INSERT INTO automation_approval_events (approval_id, action, actor, note) VALUES ($1::uuid, 'requested', $2, $3)`,
      [id, input.requestedBy, input.summary],
    );
    return id;
  }

  async listApprovals(status?: string): Promise<Record<string, unknown>[]> {
    const result = await this.db.query(
      `SELECT id::text, execution_id::text, node_key, customer_id::text, project_id::text,
              title, summary, payload_json, status, requested_by, requested_at, expires_at,
              decided_by, decided_at, decision_note
         FROM automation_approvals
        WHERE ($1::text IS NULL OR status = $1)
        ORDER BY requested_at DESC
        LIMIT 100`,
      [status ?? null],
    );
    return result.rows;
  }

  async getApproval(id: string): Promise<Record<string, unknown> | null> {
    const result = await this.db.query(
      `SELECT id::text, execution_id::text, node_key, status, requested_by
         FROM automation_approvals WHERE id = $1::uuid`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async decideApproval(id: string, status: 'approved' | 'rejected', actor: string, note: string | null): Promise<void> {
    await this.db.query(
      `UPDATE automation_approvals
          SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
        WHERE id = $1::uuid AND status = 'pending'`,
      [id, status, actor, note],
    );
    await this.db.query(
      `INSERT INTO automation_approval_events (approval_id, action, actor, note) VALUES ($1::uuid, $2, $3, $4)`,
      [id, status, actor, note],
    );
  }

  /** Records the same decision on an SEO agent item. Does not touch the client site. */
  async mirrorSeoItemDecision(approvalId: string, status: 'approved' | 'rejected', actor: string, note: string | null): Promise<{
    id: string;
    proposal_type: string;
    title: string;
    customer_id: string;
    payload_json: Record<string, unknown>;
  } | null> {
    try {
      const approval = await this.db.query(
        `SELECT payload_json FROM automation_approvals WHERE id = $1::uuid`,
        [approvalId],
      );
      const payload = (approval.rows[0]?.payload_json ?? {}) as Record<string, unknown>;
      const itemId = payload.seo_item_id;
      if (!itemId) return null;
      const updated = await this.db.query(
        `UPDATE seo_agent_items
            SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
          WHERE id = $1::uuid AND status = 'pending'
          RETURNING id::text, proposal_type, title, customer_id::text, payload_json`,
        [itemId, status, actor, note],
      );
      const row = updated.rows[0];
      if (!row) return null;
      await this.db.query(
        `INSERT INTO seo_agent_item_events (item_id, action, actor, note) VALUES ($1::uuid, $2, $3, $4)`,
        [itemId, status, actor, note],
      );
      const stored = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) as Record<string, unknown> : (row.payload_json ?? {}) as Record<string, unknown>;
      return {
        id: String(row.id),
        proposal_type: String(row.proposal_type ?? ''),
        title: String(row.title ?? ''),
        customer_id: String(row.customer_id ?? ''),
        payload_json: stored,
      };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '42P01' || code === '42703') return null;
      throw err;
    }
  }

  async expireApprovals(): Promise<Array<{ id: string; execution_id: string }>> {
    const result = await this.db.query(
      `UPDATE automation_approvals
          SET status = 'expired'
        WHERE status = 'pending' AND expires_at < NOW()
        RETURNING id::text, execution_id::text`,
    );
    for (const row of result.rows) {
      await this.db.query(
        `INSERT INTO automation_approval_events (approval_id, action, note) VALUES ($1::uuid, 'expired', 'ttl')`,
        [row.id],
      );
      await this.markExecution(String(row.execution_id), {
        status: 'cancelled',
        error: 'approval_expired',
        ended: true,
      });
    }
    return result.rows.map((row) => ({ id: String(row.id), execution_id: String(row.execution_id) }));
  }

  async listCaps(): Promise<Record<string, unknown>[]> {
    const result = await this.db.query(
      `SELECT id::text, scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active, updated_by, updated_at
         FROM automation_budget_caps ORDER BY scope, provider`,
    );
    return result.rows;
  }

  async upsertCap(input: {
    scope: string;
    scopeId: string | null;
    provider: string;
    dailyCapUsd: number | null;
    monthlyCapUsd: number | null;
    active: boolean;
    actor: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO automation_budget_caps (scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (scope, scope_id, provider)
       DO UPDATE SET daily_cap_usd = EXCLUDED.daily_cap_usd,
                     monthly_cap_usd = EXCLUDED.monthly_cap_usd,
                     active = EXCLUDED.active,
                     updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()`,
      [input.scope, input.scopeId ?? '', input.provider, input.dailyCapUsd, input.monthlyCapUsd, input.active, input.actor],
    );
  }

  async spend(scope: 'global' | 'customer' | 'project', scopeId: string | null, provider: string): Promise<{ dailyUsd: number; monthlyUsd: number }> {
    const customerId = scope === 'customer' ? blankToNull(scopeId) : null;
    const projectId = scope === 'project' ? blankToNull(scopeId) : null;
    const result = await this.db.query(
      `SELECT
         COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'), 0)::float AS daily,
         COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'), 0)::float AS monthly
         FROM automation_cost_ledger
        WHERE (provider = $1 OR $1 = 'all')
          AND (
            $2 = 'global'
            OR ($2 = 'customer' AND customer_id = $3::bigint)
            OR ($2 = 'project' AND project_id = $4::uuid)
          )`,
      [provider, scope, customerId, projectId],
    );
    return { dailyUsd: Number(result.rows[0]?.daily ?? 0), monthlyUsd: Number(result.rows[0]?.monthly ?? 0) };
  }

  async insertCost(input: {
    executionId: string;
    nodeKey: string;
    provider: string;
    costUsd: number;
    customerId: string | null;
    projectId: string | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO automation_cost_ledger (execution_id, node_key, provider, units, cost_usd, customer_id, project_id)
       VALUES ($1::uuid, $2, $3, 1, $4, $5::bigint, $6::uuid)`,
      [input.executionId, input.nodeKey, input.provider, input.costUsd, input.customerId, input.projectId],
    );
  }

  async allowlistHosts(): Promise<string[]> {
    const result = await this.db.query(
      `SELECT host FROM automation_webhook_allowlist WHERE active IS TRUE ORDER BY host`,
    );
    return result.rows.map((row) => String(row.host));
  }

  async applyBudgetChange(input: {
    caps: Array<{
      scope: string;
      scopeId: string;
      provider: string;
      dailyCapUsd: number | null;
      monthlyCapUsd: number | null;
      active: boolean;
    }>;
    hosts: string[] | null;
    ttlHours: number | null;
    actor: string;
  }): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      for (const cap of input.caps) {
        await client.query(
          `INSERT INTO automation_budget_caps (scope, scope_id, provider, daily_cap_usd, monthly_cap_usd, active, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (scope, scope_id, provider)
           DO UPDATE SET daily_cap_usd = EXCLUDED.daily_cap_usd,
                         monthly_cap_usd = EXCLUDED.monthly_cap_usd,
                         active = EXCLUDED.active,
                         updated_by = EXCLUDED.updated_by,
                         updated_at = NOW()`,
          [cap.scope, cap.scopeId, cap.provider, cap.dailyCapUsd, cap.monthlyCapUsd, cap.active, input.actor],
        );
      }
      if (input.hosts) {
        await client.query(
          `UPDATE automation_webhook_allowlist SET active = FALSE, updated_by = $1, updated_at = NOW()`,
          [input.actor],
        );
        for (const host of input.hosts) {
          await client.query(
            `INSERT INTO automation_webhook_allowlist (host, active, updated_by)
             VALUES ($1, TRUE, $2)
             ON CONFLICT (host) DO UPDATE SET active = TRUE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [host, input.actor],
          );
        }
      }
      if (input.ttlHours != null) {
        await client.query(
          `INSERT INTO automation_settings (key, value_json, updated_by, updated_at)
           VALUES ('approval_ttl_hours', jsonb_build_object('hours', $1::int), $2, NOW())
           ON CONFLICT (key) DO UPDATE
             SET value_json = EXCLUDED.value_json, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [input.ttlHours, input.actor],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async replaceAllowlist(hosts: string[], actor: string): Promise<void> {
    await this.db.query(`UPDATE automation_webhook_allowlist SET active = FALSE, updated_by = $1, updated_at = NOW()`, [actor]);
    for (const host of hosts) {
      const name = host.trim().toLowerCase();
      if (!name) continue;
      await this.db.query(
        `INSERT INTO automation_webhook_allowlist (host, active, updated_by)
         VALUES ($1, TRUE, $2)
         ON CONFLICT (host) DO UPDATE SET active = TRUE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [name, actor],
      );
    }
  }
}

function blankToNull(value: string | null): string | null {
  const text = String(value ?? '').trim();
  return text ? text : null;
}

function mapWorkflow(row: Record<string, unknown>): AutomationWorkflowRecord {
  return {
    id: String(row.id ?? ''),
    client_id: (row.client_id as string | null) ?? null,
    customer_id: row.customer_id == null ? null : String(row.customer_id),
    project_id: (row.project_id as string | null) ?? null,
    name: String(row.name ?? ''),
    trigger_type: String(row.trigger_type ?? 'event') as AutomationWorkflowRecord['trigger_type'],
    status: String(row.status ?? 'draft') as AutomationWorkflowRecord['status'],
    version: Number(row.version ?? 1),
    definition_json: (row.definition_json as Record<string, unknown>) ?? {},
    created_by: (row.created_by as string | null) ?? null,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}
