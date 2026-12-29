import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { crmCpqlEnabled, crmKpiRecommendEnabled, crmRevenueSyncEnabled } from './meta-agent-flags';
import { LEAD_TZ_JOIN, LEAD_TZ_WITH, leadDateSql, leadDateSqlJoined, requireLeadTimezone } from './meta-lead-date';
import { UUID_RE } from './meta-console.base';
import { MetaPrincipal, MetaPrincipalService } from './meta-principal.service';

type Staff = StaffJwtPayload | undefined;

const LEAD_DATE_SQL = leadDateSqlJoined();
const LEAD_DATE_SQL_CLIENT = leadDateSql('c.tenant_id', 'l.agency_client_id', 'NULL', 'NULL');

@Injectable()
export class MetaCrmKpiService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
  ) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async cpql(
    staff: Staff,
    query: { client_id?: string; date_from?: string; date_to?: string; level?: string },
  ): Promise<Record<string, unknown>> {
    if (!crmCpqlEnabled()) throw new NotFoundException({ error: 'crm_cpql_disabled' });
    const principal = await this.requireStaff(staff);
    const clientId = this.requireClient(principal, query.client_id);
    const level = query.level === 'ad' || query.level === 'adset' ? query.level : 'campaign';
    try {
      return await runWithMetaTenant(principal.tenantId, () => this.readCpql(principal.tenantId as string, clientId, query, level));
    } catch (err) {
      this.rethrowKnown(err);
      throw new ServiceUnavailableException({ error: 'crm_cpql_unavailable' });
    }
  }

  async revenueReconciliation(
    staff: Staff,
    query: { client_id?: string; date_from?: string; date_to?: string },
  ): Promise<Record<string, unknown>> {
    if (!crmRevenueSyncEnabled()) throw new NotFoundException({ error: 'crm_revenue_sync_disabled' });
    const principal = await this.requireStaff(staff);
    const clientId = this.requireClient(principal, query.client_id);
    try {
      return await runWithMetaTenant(principal.tenantId, async () => {
        const clauses = ['tenant_id = $1::uuid'];
        const values: unknown[] = [principal.tenantId];
        if (clientId) {
          values.push(clientId);
          clauses.push(`client_id = $${values.length}::uuid`);
        }
        if (query.date_from?.trim()) {
          values.push(query.date_from.trim());
          clauses.push(`revenue_date >= $${values.length}::date`);
        }
        if (query.date_to?.trim()) {
          values.push(query.date_to.trim());
          clauses.push(`revenue_date <= $${values.length}::date`);
        }
        const result = await queryWithMetaTenant(
          this.db,
          `SELECT source_type, status, COUNT(*)::int AS n, COALESCE(SUM(amount_vnd), 0) AS amount_vnd
             FROM meta_revenue_attribution
            WHERE ${clauses.join(' AND ')}
            GROUP BY 1, 2`,
          values,
          { alwaysTenant: true },
        );
        return { ok: true, tenant_id: principal.tenantId, client_id: clientId, rows: result.rows };
      });
    } catch (err) {
      this.rethrowKnown(err);
      throw new ServiceUnavailableException({ error: 'crm_revenue_unavailable' });
    }
  }

  async portalCrmKpis(
    user: PortalJwtPayload,
    query: { date_from?: string; date_to?: string },
  ): Promise<Record<string, unknown>> {
    if (!crmKpiRecommendEnabled()) return { ok: false, error: 'disabled' };
    const clientId = String(user?.client_id ?? '').trim();
    if (!UUID_RE.test(clientId)) throw new ForbiddenException({ error: 'client_scope_denied' });
    const lookup = await this.db.query(
      `SELECT public.ptt_meta_portal_client_tenant($1::uuid)::text AS tenant_id`,
      [clientId],
    );
    const tenantId = (lookup.rows[0] as { tenant_id?: string } | undefined)?.tenant_id ?? '';
    if (!tenantId) throw new ForbiddenException({ error: 'client_scope_denied' });
    try {
      return await runWithMetaTenant(tenantId, async () => {
        const owner = await queryWithMetaTenant(
          this.db,
          `SELECT tenant_id::text AS tenant_id FROM clients WHERE id = $1::uuid AND tenant_id = $2::uuid`,
          [clientId, tenantId],
          { alwaysTenant: true },
        );
        if (!(owner.rows[0] as { tenant_id?: string } | undefined)?.tenant_id) {
          throw new ForbiddenException({ error: 'client_scope_denied' });
        }
        const cpql = await this.readCpql(tenantId, clientId, query, 'campaign');
        const values: unknown[] = [tenantId, clientId];
        let dateSql = '';
        if (query.date_from?.trim()) {
          values.push(query.date_from.trim());
          dateSql += ` AND performance_date >= $${values.length}::date`;
        }
        if (query.date_to?.trim()) {
          values.push(query.date_to.trim());
          dateSql += ` AND performance_date <= $${values.length}::date`;
        }
        const perf = await queryWithMetaTenant(
          this.db,
          `SELECT COALESCE(SUM(spend), 0) AS spend,
                  COALESCE(SUM(conversion_value), 0) AS conversion_value,
                  COALESCE(SUM(conversion_value_platform), 0) AS conversion_value_platform,
                  COALESCE(SUM(leads_qualified), 0) AS leads_qualified
             FROM daily_performance
            WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND channel = 'meta'
              AND COALESCE(insight_level, 'campaign') IN ('campaign', '')
              ${dateSql}`,
          values,
          { alwaysTenant: true },
        );
        const unmatchedValues: unknown[] = [tenantId, clientId];
        let unmatchedDates = '';
        if (query.date_from?.trim()) {
          unmatchedValues.push(query.date_from.trim());
          unmatchedDates += ` AND revenue_date >= $${unmatchedValues.length}::date`;
        }
        if (query.date_to?.trim()) {
          unmatchedValues.push(query.date_to.trim());
          unmatchedDates += ` AND revenue_date <= $${unmatchedValues.length}::date`;
        }
        const unmatched = await queryWithMetaTenant(
          this.db,
          `SELECT COUNT(*)::int AS n FROM meta_revenue_attribution
            WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND status = 'unmatched_ad'
              ${unmatchedDates}`,
          unmatchedValues,
          { alwaysTenant: true },
        );
        const row = (perf.rows[0] ?? {}) as Record<string, unknown>;
        const spend = Number(row.spend ?? 0);
        const crm = Number(row.conversion_value ?? 0);
        const platform = Number(row.conversion_value_platform ?? 0);
        const objects = Array.isArray(cpql.objects) ? (cpql.objects as Array<Record<string, unknown>>) : [];
        const officialQualified = objects.reduce((sum, item) => sum + Number(item.leads_qualified ?? 0), 0);
        const officialSpend = objects.reduce((sum, item) => sum + Number(item.spend ?? 0), 0);
        const provisionalQualified = objects.reduce((sum, item) => sum + Number(item.leads_qualified_provisional ?? 0), 0);
        const youngValues: unknown[] = [tenantId, clientId];
        let youngDates = '';
        if (query.date_from?.trim()) {
          youngValues.push(query.date_from.trim());
          youngDates += ` AND ${LEAD_DATE_SQL_CLIENT} >= $${youngValues.length}::date`;
        }
        if (query.date_to?.trim()) {
          youngValues.push(query.date_to.trim());
          youngDates += ` AND ${LEAD_DATE_SQL_CLIENT} <= $${youngValues.length}::date`;
        }
        const young = await queryWithMetaTenant(
          this.db,
          `SELECT COUNT(*)::int AS n
             FROM crm_leads l
             JOIN clients c ON c.id = l.agency_client_id
            WHERE c.tenant_id = $1::uuid AND l.agency_client_id = $2::uuid
              AND COALESCE(l.is_duplicate, FALSE) = FALSE
              AND COALESCE(l.received_at, l.created_at) > NOW() - INTERVAL '30 days'
              ${youngDates}`,
          youngValues,
          { alwaysTenant: true },
        );
        const hasYoung = Number((young.rows[0] as { n?: number } | undefined)?.n ?? 0) > 0;
        return {
          ok: true,
          client_id: clientId,
          cpql: officialQualified > 0 ? Math.round((officialSpend / officialQualified) * 100) / 100 : null,
          cpql_label: officialQualified > 0 ? null : 'chưa có dữ liệu',
          cpql_provisional:
            provisionalQualified > 0
              ? Math.round((officialSpend / (officialQualified + provisionalQualified)) * 100) / 100
              : null,
          cpql_provisional_label: provisionalQualified > 0 ? 'chưa chín' : null,
          roas: spend > 0 && crm > 0 ? Math.round((crm / spend) * 10000) / 10000 : null,
          roas_label: crm > 0 ? (hasYoung ? 'tạm tính' : 'ROAS thật (CRM)') : 'chưa có dữ liệu',
          roas_platform: spend > 0 && platform > 0 ? Math.round((platform / spend) * 10000) / 10000 : null,
          leads_qualified: officialQualified > 0 ? officialQualified : null,
          deal_revenue: crm > 0 ? crm : null,
          unmatched_ad: Number((unmatched.rows[0] as { n?: number } | undefined)?.n ?? 0),
        };
      });
    } catch (err) {
      this.rethrowKnown(err);
      throw new ServiceUnavailableException({ error: 'crm_kpi_unavailable' });
    }
  }

  private async readCpql(
    tenantId: string,
    clientId: string | null,
    query: { date_from?: string; date_to?: string },
    level: string,
  ): Promise<Record<string, unknown>> {
    const clauses = ['c.tenant_id = $1::uuid', 'COALESCE(l.is_duplicate, FALSE) = FALSE'];
    const values: unknown[] = [tenantId];
    if (clientId) {
      values.push(clientId);
      clauses.push(`l.agency_client_id = $${values.length}::uuid`);
    }
    const dated = Boolean(query.date_from?.trim() || query.date_to?.trim());
    if (dated) {
      await requireLeadTimezone(this.db);
    }
    if (query.date_from?.trim()) {
      values.push(query.date_from.trim());
      clauses.push(`${LEAD_DATE_SQL} >= $${values.length}::date`);
    }
    if (query.date_to?.trim()) {
      values.push(query.date_to.trim());
      clauses.push(`${LEAD_DATE_SQL} <= $${values.length}::date`);
    }
    const objectCol = level === 'ad' ? 'a.ad_id' : level === 'adset' ? 'a.adset_id' : 'a.campaign_id';
    const result = await queryWithMetaTenant(
      this.db,
      `${dated ? LEAD_TZ_WITH : ''}
      SELECT ${objectCol} AS object_id,
              COUNT(*)::int AS leads_matched,
              COUNT(*) FILTER (WHERE s.is_qualified IS TRUE)::int AS leads_qualified,
              COUNT(*) FILTER (
                WHERE s.lead_id IS NULL
                  AND COALESCE(l.received_at, l.created_at) > NOW() - (COALESCE(def.maturity_days, 7) * INTERVAL '1 day')
                  AND (l.meta_json->>'lead_score') ~ '^[0-9]+(\\.[0-9]+)?$'
                  AND (l.meta_json->>'lead_score')::numeric >= COALESCE(def.min_lead_score, 80)
                  AND (l.meta_json->>'lead_score')::numeric <= 100
              )::int AS leads_qualified_provisional
         FROM crm_leads l
         JOIN clients c ON c.id = l.agency_client_id
         LEFT JOIN meta_lead_attribution a
           ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
         LEFT JOIN meta_lead_quality_snapshots s
           ON s.lead_id = l.sqlite_lead_id AND s.tenant_id = c.tenant_id
         LEFT JOIN LATERAL (
           SELECT d.min_lead_score, d.maturity_days
             FROM meta_quality_definitions d
            WHERE d.tenant_id = c.tenant_id
              AND (d.client_id = l.agency_client_id OR d.client_id IS NULL)
            ORDER BY d.client_id NULLS LAST
            LIMIT 1
         ) def ON TRUE
         ${dated ? LEAD_TZ_JOIN : ''}
        WHERE ${clauses.join(' AND ')}
          AND a.match_method IS NOT NULL AND a.match_method <> 'unmatched'
          AND ${objectCol} IS NOT NULL
        GROUP BY 1`,
      values,
      { alwaysTenant: true },
    );
    const spendValues: unknown[] = [tenantId];
    const spendClauses = ["dp.channel = 'meta'", 'c.tenant_id = $1::uuid'];
    if (clientId) {
      spendValues.push(clientId);
      spendClauses.push(`dp.client_id = $${spendValues.length}::uuid`);
    }
    if (query.date_from?.trim()) {
      spendValues.push(query.date_from.trim());
      spendClauses.push(`dp.performance_date >= $${spendValues.length}::date`);
    }
    if (query.date_to?.trim()) {
      spendValues.push(query.date_to.trim());
      spendClauses.push(`dp.performance_date <= $${spendValues.length}::date`);
    }
    const objectExpr = level === 'ad' ? 'dp.external_ad_id' : level === 'adset' ? 'dp.external_adset_id' : 'dp.external_campaign_id';
    if (level === 'campaign') spendClauses.push("COALESCE(dp.insight_level, 'campaign') IN ('campaign', '')");
    else spendClauses.push(`dp.insight_level = '${level}'`);
    const spend = await queryWithMetaTenant(
      this.db,
      `SELECT ${objectExpr} AS object_id, COALESCE(SUM(dp.spend), 0) AS spend
         FROM daily_performance dp
         JOIN clients c ON c.id = dp.client_id
        WHERE ${spendClauses.join(' AND ')}
        GROUP BY 1`,
      spendValues,
      { alwaysTenant: true },
    );
    const spendMap = new Map<string, number>();
    for (const row of spend.rows as Array<{ object_id?: string; spend?: string }>) {
      spendMap.set(String(row.object_id ?? ''), Number(row.spend ?? 0));
    }
    const objects = (result.rows as Array<Record<string, unknown>>).map((row) => {
      const objectId = String(row.object_id ?? '');
      const qualified = Number(row.leads_qualified ?? 0);
      const spendValue = spendMap.get(objectId) ?? 0;
      return {
        object_id: objectId,
        spend: spendValue,
        leads_matched: Number(row.leads_matched ?? 0),
        leads_qualified: qualified,
        leads_qualified_provisional: Number(row.leads_qualified_provisional ?? 0),
        cpql: qualified > 0 ? Math.round((spendValue / qualified) * 100) / 100 : null,
        cpql_label: qualified > 0 ? null : 'chưa có lead đạt',
      };
    });
    return { ok: true, tenant_id: tenantId, client_id: clientId, level, objects };
  }

  private async requireStaff(staff: Staff): Promise<MetaPrincipal> {
    let principal: MetaPrincipal;
    try {
      principal = await this.principals.resolve(staff);
    } catch (err) {
      if (err instanceof ForbiddenException || (err as { status?: number })?.status === 403) throw err;
      throw err;
    }
    if (!principal.tenantId) throw new ForbiddenException({ error: 'tenant_scope_denied' });
    return principal;
  }

  private async loadQualityDefinition(
    tenantId: string,
    clientId: string | null,
  ): Promise<{ min_lead_score: number; maturity_days: number }> {
    if (clientId) {
      const clientDef = await queryWithMetaTenant(
        this.db,
        `SELECT min_lead_score, maturity_days
           FROM meta_quality_definitions
          WHERE tenant_id = $1::uuid AND client_id = $2::uuid`,
        [tenantId, clientId],
        { alwaysTenant: true },
      );
      const row = clientDef.rows[0] as { min_lead_score?: number; maturity_days?: number } | undefined;
      if (row) {
        return { min_lead_score: Number(row.min_lead_score ?? 80), maturity_days: Number(row.maturity_days ?? 7) };
      }
    }
    const tenantDef = await queryWithMetaTenant(
      this.db,
      `SELECT min_lead_score, maturity_days
         FROM meta_quality_definitions
        WHERE tenant_id = $1::uuid AND client_id IS NULL`,
      [tenantId],
      { alwaysTenant: true },
    );
    const row = tenantDef.rows[0] as { min_lead_score?: number; maturity_days?: number } | undefined;
    if (row) {
      return { min_lead_score: Number(row.min_lead_score ?? 80), maturity_days: Number(row.maturity_days ?? 7) };
    }
    return { min_lead_score: 80, maturity_days: 7 };
  }

  private requireClient(principal: MetaPrincipal, raw?: string): string | null {
    const clientId = (raw ?? '').trim();
    if (clientId && !UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    if (!clientId && !principal.tenantWide) throw new BadRequestException({ error: 'client_id_required' });
    if (clientId && !principal.tenantWide && !principal.clientIds.map((id) => id.toLowerCase()).includes(clientId.toLowerCase())) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
    return clientId || null;
  }

  private rethrowKnown(err: unknown): void {
    if (
      err instanceof BadRequestException ||
      err instanceof ForbiddenException ||
      err instanceof NotFoundException ||
      err instanceof ServiceUnavailableException
    ) {
      throw err;
    }
  }
}
