import { ForbiddenException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { getMetaTenantSession, queryWithMetaTenant } from '../meta-alerts/meta-tenant-scope';

const FLAG = 'PTT_META_AGENT_RECOMMENDATIONS_ENABLED';
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const VIEW = 'meta_agent_rec:view';
const DECIDE = 'meta_agent_rec:decide';
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const STATUSES = new Set(['chờ duyệt', 'hết hạn', 'accepted_manual', 'từ chối', 'hoãn']);
// Read-only columns the ops-web screens show. Nothing here is written back to Meta.
const READ_COLUMNS = `id, client_id, ad_account_id, type, object_id, action, reason, expected_impact,
       confidence, risk_level, playbook_code, status, expires_at, created_at, weak_label`;

export function recommendationsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has((env[FLAG] ?? '').trim().toLowerCase());
}

@Injectable()
export class RecommendationsService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private gate(caps: readonly string[], needed: string): string | null {
    if (!recommendationsEnabled()) return 'recommendations_disabled';
    const tenantId = getMetaTenantSession();
    if (!tenantId) return 'tenant_scope_denied';
    if (!caps.includes(needed)) throw new ForbiddenException({ error: 'missing_cap' });
    return null;
  }

  async list(
    caps: readonly string[],
    query: { status?: string; client_id?: string } = {},
  ): Promise<{ ok: boolean; error?: string; rows?: unknown[] }> {
    const error = this.gate(caps, VIEW);
    if (error) return { ok: false, error };
    const status = (query.status ?? '').trim();
    const clientId = (query.client_id ?? '').trim();
    if (status && !STATUSES.has(status)) return { ok: false, error: 'status_unknown' };
    if (clientId && !UUID.test(clientId)) return { ok: false, error: 'client_id_invalid' };
    const tenantId = getMetaTenantSession();
    const values: unknown[] = [tenantId];
    let where = 'tenant_id = $1::uuid';
    if (status) {
      values.push(status);
      where += ` AND status = $${values.length}`;
    }
    if (clientId) {
      values.push(clientId);
      where += ` AND client_id = $${values.length}::uuid`;
    }
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT ${READ_COLUMNS}
       FROM meta_recommendations
       WHERE ${where}
       ORDER BY created_at DESC, id`,
      values,
    );
    const policy = await this.latestPolicy(tenantId);
    const rows = result.rows.map((row) => ({
      ...row,
      policy: policy.get(String((row as { id: string }).id)) ?? null,
    }));
    return { ok: true, rows };
  }

  /** Latest simulate-stage policy result per recommendation. A missing table means "not evaluated". */
  private async latestPolicy(tenantId: string | null): Promise<Map<string, { decision: string; explanation: string }>> {
    const out = new Map<string, { decision: string; explanation: string }>();
    try {
      const result = await queryWithMetaTenant(
        this.db,
        `SELECT DISTINCT ON (recommendation_id) recommendation_id::text AS recommendation_id, decision, explanation
         FROM meta_policy_evaluations
         WHERE tenant_id = $1::uuid AND stage = 'simulate' AND recommendation_id IS NOT NULL
         ORDER BY recommendation_id, evaluated_at DESC`,
        [tenantId],
      );
      for (const row of result.rows as Array<{ recommendation_id: string; decision: string; explanation: string }>) {
        out.set(row.recommendation_id, { decision: row.decision, explanation: row.explanation });
      }
    } catch {
      /* the policy table is created by a later migration; show "chưa đánh giá" */
    }
    return out;
  }

  async detail(id: string, caps: readonly string[]): Promise<{ ok: boolean; error?: string; row?: unknown }> {
    const error = this.gate(caps, VIEW);
    if (error) return { ok: false, error };
    if (!UUID.test(id)) return { ok: false, error: 'id_invalid' };
    const tenantId = getMetaTenantSession();
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT ${READ_COLUMNS}, evidence, measurement_method
       FROM meta_recommendations
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [id, tenantId],
    );
    const row = result.rows[0] as { id: string } | undefined;
    if (!row) return { ok: true, row: null };
    const policy = await this.latestPolicy(tenantId);
    return { ok: true, row: { ...row, policy: policy.get(row.id) ?? null } };
  }

  async kpi(caps: readonly string[]): Promise<{ ok: boolean; error?: string; rows?: unknown[] }> {
    const error = this.gate(caps, VIEW);
    if (error) return { ok: false, error };
    const result = await queryWithMetaTenant(
      this.db,
      `SELECT decision, count(*)::int AS n
       FROM meta_recommendation_feedback
       WHERE tenant_id = $1::uuid
       GROUP BY decision`,
      [getMetaTenantSession()],
    );
    return { ok: true, rows: result.rows };
  }

  async feedback(
    id: string,
    body: { decision?: string; reason_code?: string; comment?: string; decided_by?: string },
    caps: readonly string[],
  ): Promise<{ ok: boolean; error?: string; status?: string }> {
    const error = this.gate(caps, DECIDE);
    if (error) return { ok: false, error };
    const decision = (body.decision ?? '').trim();
    if (!['accept', 'edit_accept', 'reject', 'postpone'].includes(decision)) {
      return { ok: false, error: 'decision_unknown' };
    }
    if (decision === 'reject' && !(body.reason_code ?? '').trim()) {
      return { ok: false, error: 'reason_required' };
    }
    const tenantId = getMetaTenantSession();
    const status = decision === 'reject' ? 'từ chối' : decision === 'postpone' ? 'hoãn' : 'accepted_manual';
    const manual =
      status === 'accepted_manual'
        ? { kind: 'manual_ads_manager', waiting_on: 'Q-N2', summary: 'Người phụ trách tự làm trên Ads Manager' }
        : null;
    const updated = await queryWithMetaTenant(
      this.db,
      `UPDATE meta_recommendations SET status = $3
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'chờ duyệt'`,
      [id, tenantId, status],
    );
    if ((updated.rowCount ?? 0) < 1) {
      throw new ForbiddenException({ error: 'tenant_scope_denied' });
    }
    await queryWithMetaTenant(
      this.db,
      `INSERT INTO meta_recommendation_feedback
         (id, tenant_id, recommendation_id, decision, reason_code, comment, decided_by, manual_task)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::jsonb)`,
      [
        randomUUID(),
        tenantId,
        id,
        decision,
        body.reason_code ?? null,
        body.comment ?? '',
        body.decided_by ?? '',
        manual ? JSON.stringify(manual) : null,
      ],
    );
    return { ok: true, status };
  }
}
