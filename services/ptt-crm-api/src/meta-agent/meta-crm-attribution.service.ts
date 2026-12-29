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
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { crmAttributionEnabled } from './meta-agent-flags';
import { LEAD_TZ_JOIN, LEAD_TZ_WITH, leadDateSqlJoined, requireLeadTimezone } from './meta-lead-date';
import { UUID_RE } from './meta-console.base';
import { MetaPrincipal, MetaPrincipalService } from './meta-principal.service';

type Staff = StaffJwtPayload | undefined;

type Bucket = {
  total: number;
  matched_ad: number;
  matched_adset: number;
  matched_campaign: number;
  unmatched: number;
  unmatched_reasons: Record<string, number>;
  coverage_pct: number | null;
};

function emptyBucket(): Bucket {
  return {
    total: 0,
    matched_ad: 0,
    matched_adset: 0,
    matched_campaign: 0,
    unmatched: 0,
    unmatched_reasons: {},
    coverage_pct: null,
  };
}

@Injectable()
export class MetaCrmAttributionService implements OnModuleDestroy {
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

  async coverage(
    staff: Staff,
    query: { client_id?: string; date_from?: string; date_to?: string },
  ): Promise<Record<string, unknown>> {
    if (!crmAttributionEnabled()) throw new NotFoundException({ error: 'crm_attribution_disabled' });
    let principal: MetaPrincipal;
    try {
      principal = await this.principals.resolve(staff);
    } catch (err) {
      if (err instanceof ForbiddenException || (err as { status?: number })?.status === 403) throw err;
      throw err;
    }
    if (!principal.tenantId) throw new ForbiddenException({ error: 'tenant_scope_denied' });

    const clientId = (query.client_id ?? '').trim();
    if (clientId && !UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    if (clientId && !principal.tenantWide && !principal.clientIds.map((id) => id.toLowerCase()).includes(clientId.toLowerCase())) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }

    const clauses = ['c.tenant_id = $1::uuid', 'COALESCE(l.is_duplicate, FALSE) = FALSE'];
    const values: unknown[] = [principal.tenantId];
    if (clientId) {
      values.push(clientId);
      clauses.push(`l.agency_client_id = $${values.length}::uuid`);
    } else if (!principal.tenantWide) {
      values.push(principal.clientIds);
      clauses.push(`l.agency_client_id = ANY($${values.length}::uuid[])`);
    }
    const dated = Boolean(query.date_from?.trim() || query.date_to?.trim());
    if (dated) {
      await requireLeadTimezone(this.db);
    }
    if (query.date_from?.trim()) {
      values.push(query.date_from.trim());
      clauses.push(`${leadDateSqlJoined()} >= $${values.length}::date`);
    }
    if (query.date_to?.trim()) {
      values.push(query.date_to.trim());
      clauses.push(`${leadDateSqlJoined()} <= $${values.length}::date`);
    }

    try {
      const result = await runWithMetaTenant(principal.tenantId, () =>
        queryWithMetaTenant(
          this.db,
          `${dated ? LEAD_TZ_WITH : ''}
          SELECT COALESCE(a.lead_source,
                           CASE
                             WHEN COALESCE(l.meta_leadgen_id, l.meta_json->>'facebook_leadgen_id', '') <> ''
                               OR lower(COALESCE(l.channel, '')) IN ('meta', 'facebook')
                             THEN 'lead_ads'
                             WHEN lower(COALESCE(l.channel, '')) IN ('website', 'form', 'web')
                             THEN 'website'
                             ELSE 'other'
                           END) AS lead_source,
                  a.match_level,
                  a.match_method,
                  a.unmatched_reason,
                  COUNT(*)::int AS n
             FROM crm_leads l
             JOIN clients c ON c.id = l.agency_client_id
             LEFT JOIN meta_lead_attribution a
               ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
             ${dated ? LEAD_TZ_JOIN : ''}
            WHERE ${clauses.join(' AND ')}
            GROUP BY 1, 2, 3, 4`,
          values,
          { alwaysTenant: true },
        ),
      );
      return { ok: true, tenant_id: principal.tenantId, client_id: clientId || null, ...this.fromRows(result.rows) };
    } catch (err) {
      if (
        err instanceof BadRequestException ||
        err instanceof ForbiddenException ||
        err instanceof NotFoundException ||
        err instanceof ServiceUnavailableException
      ) {
        throw err;
      }
      throw new ServiceUnavailableException({ error: 'crm_attribution_unavailable' });
    }
  }

  private fromRows(rows: Array<Record<string, unknown>>): Record<string, unknown> {
    const buckets: Record<string, Bucket> = {
      lead_ads: emptyBucket(),
      website: emptyBucket(),
      other: emptyBucket(),
    };
    for (const row of rows) {
      const source = String(row.lead_source ?? 'other');
      const bucket = buckets[source] ?? buckets.other;
      const n = Number(row.n ?? 0);
      bucket.total += n;
      const level = row.match_level == null ? null : String(row.match_level);
      if (level === 'ad') bucket.matched_ad += n;
      else if (level === 'adset') bucket.matched_adset += n;
      else if (level === 'campaign') bucket.matched_campaign += n;
      else {
        bucket.unmatched += n;
        const reason = String(row.unmatched_reason ?? (row.match_method === 'unmatched' ? 'unmatched' : 'pending'));
        bucket.unmatched_reasons[reason] = (bucket.unmatched_reasons[reason] ?? 0) + n;
      }
    }
    for (const bucket of Object.values(buckets)) {
      bucket.coverage_pct = bucket.total <= 0 ? null : Math.round((bucket.matched_ad / bucket.total) * 1000) / 10;
    }
    return {
      lead_ads: buckets.lead_ads,
      website: buckets.website,
      other: buckets.other,
      lead_ads_total: buckets.lead_ads.total,
      lead_ads_matched_ad: buckets.lead_ads.matched_ad,
      coverage_pct: buckets.lead_ads.coverage_pct,
    };
  }
}
