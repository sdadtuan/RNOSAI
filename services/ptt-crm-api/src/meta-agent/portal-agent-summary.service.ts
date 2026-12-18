import { ForbiddenException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import { c20FlagEnabled, UUID_RE } from './meta-console.base';
import { C21_FLAGS, paramValue } from './meta-insights.base';
import type { Param } from './settings.service';
import PARAMS from './policy-params.generated.json';

/**
 * Portal "agent summary" for the signed-in client only (client_id from the portal JWT, tenant from the
 * clients table). Shown only when the page flag is on AND meta_tenant_portal_settings says the tenant
 * turned it on. No Trust Score, no LLM cost, no internal note, no other client. Read only.
 */
@Injectable()
export class PortalAgentSummaryService implements OnModuleDestroy {
  private pool: Pool | null = null;
  params: readonly Param[] = PARAMS as Param[];

  constructor(private readonly config: AppConfigService) {}

  get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async summary(user: PortalJwtPayload) {
    if (!c20FlagEnabled(C21_FLAGS.portal)) return { ok: false, error: 'portal_summary_disabled' };
    const clientId = String(user?.client_id ?? '').trim();
    if (!UUID_RE.test(clientId)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const owner = await this.db.query(`SELECT tenant_id::text AS tenant_id FROM clients WHERE id = $1::uuid`, [clientId]);
    const tenantId = (owner.rows[0] as { tenant_id?: string } | undefined)?.tenant_id ?? '';
    if (!tenantId) throw new ForbiddenException({ error: 'client_scope_denied' });
    if (!(await this.tenantEnabled(tenantId))) return { ok: false, error: 'portal_summary_not_enabled' };

    const tz = paramValue(this.params, 'llm.cap_timezone');
    const values: unknown[] = [tenantId, clientId];
    let month = `date_trunc('month', current_date)::date`;
    if (typeof tz === 'string' && tz) {
      values.push(tz);
      month = `date_trunc('month', (now() AT TIME ZONE $3))::date`;
    }
    return runWithMetaTenant(tenantId, async () => {
      const out = await queryWithMetaTenant(
        this.db,
        `SELECT count(*) FILTER (WHERE r.status = 'accepted_manual')::int AS accepted,
                count(*) FILTER (WHERE r.status = 'chờ duyệt')::int AS pending
         FROM meta_recommendations r
         WHERE r.tenant_id = $1::uuid AND r.client_id = $2::uuid AND r.created_at::date >= ${month}`,
        values,
      );
      const row = (out.rows[0] ?? {}) as { accepted?: number; pending?: number };
      const accepted = Number(row.accepted ?? 0);
      const pending = Number(row.pending ?? 0);
      const order = (paramValue(this.params, 'reporting.narrative_sections') as unknown[] | null) ?? [];
      const text: Record<string, string | null> = {
        what_changed: accepted > 0 ? `${accepted} đề xuất đã được đội ngũ duyệt và làm trong kỳ.` : null,
        why: null,
        result: null,
        next_step: pending > 0 ? `${pending} đề xuất đang được đội ngũ xem xét.` : null,
      };
      return {
        ok: true,
        period: 'month',
        sections: order.map((key) => ({ key: String(key), text: text[String(key)] ?? null })),
        counts: { accepted, pending },
      };
    });
  }

  /** Fail-closed: no row, FALSE, or the table/column not migrated yet all mean "not enabled". */
  private async tenantEnabled(tenantId: string): Promise<boolean> {
    try {
      return await runWithMetaTenant(tenantId, async () => {
        const out = await queryWithMetaTenant(
          this.db,
          `SELECT portal_summary_enabled FROM meta_tenant_portal_settings WHERE tenant_id = $1::uuid`,
          [tenantId],
        );
        return (out.rows[0] as { portal_summary_enabled?: unknown } | undefined)?.portal_summary_enabled === true;
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '42P01' || code === '42703') return false;
      throw err;
    }
  }
}
