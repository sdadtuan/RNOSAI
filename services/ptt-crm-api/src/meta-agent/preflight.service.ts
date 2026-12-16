import { BadRequestException, Injectable } from '@nestjs/common';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { maskValue } from './meta-agent-log-mask';
import { C20_CAPS, C20_FLAGS, MetaConsoleBase, UUID_RE } from './meta-console.base';

const VERDICTS = new Set(['PASS', 'WARN', 'BLOCK']);
const LIMIT = 200;

/**
 * Pre-flight page (FR-10.10 to FR-10.15). Read only: the rules run in Python (ptt_meta/preflight.py) and
 * leave their results in meta_preflight_checks. This service shows those results, the per-client
 * trusted config and the size of the term dictionary. It never runs a rule, never calls Meta, and
 * never returns the terms themselves.
 */
@Injectable()
export class PreflightService {
  constructor(private readonly base: MetaConsoleBase) {}

  async overview(staff: StaffJwtPayload | undefined, query: { client_id?: string; verdict?: string } = {}) {
    const gate = await this.base.authorize(staff, C20_FLAGS.preflight, 'preflight_disabled', C20_CAPS.preflightView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    const clientId = (query.client_id ?? '').trim();
    const verdict = (query.verdict ?? '').trim().toUpperCase();
    if (clientId && !UUID_RE.test(clientId)) throw new BadRequestException({ error: 'client_id_invalid' });
    if (verdict && !VERDICTS.has(verdict)) throw new BadRequestException({ error: 'verdict_unknown' });
    const access = { scope: principal.tenantWide ? 'tenant' : 'assigned' };

    return runWithMetaTenant(principal.tenantId, async () => {
      if (clientId) await this.base.assertClientInScope(principal, clientId);
      const clients = await this.base.visibleClients(principal);
      if (!principal.tenantWide && principal.clientIds.length === 0) {
        return { ok: true, checks: [], summary: {}, config: [], dictionary: [], clients, access };
      }

      const values: unknown[] = [principal.tenantId];
      let where = 'k.tenant_id = $1::uuid';
      if (clientId) {
        values.push(clientId);
        where += ` AND k.client_id = $${values.length}::uuid`;
      }
      if (verdict) {
        values.push(verdict);
        where += ` AND k.verdict = $${values.length}`;
      }
      where += this.base.scopeSql(principal, 'k.client_id', values);
      const checks = await queryWithMetaTenant(
        this.base.db,
        `SELECT k.id::text AS id, k.client_id::text AS client_id, c.name AS client_name, k.object_ref,
                k.ruleset_version, k.verdict, k.results, k.checked_at
         FROM meta_preflight_checks k
         LEFT JOIN clients c ON c.id = k.client_id AND c.tenant_id = k.tenant_id
         WHERE ${where}
         ORDER BY k.checked_at DESC, k.id
         LIMIT ${LIMIT}`,
        values,
      );

      const sumValues: unknown[] = [principal.tenantId];
      let sumWhere = 'k.tenant_id = $1::uuid';
      if (clientId) {
        sumValues.push(clientId);
        sumWhere += ` AND k.client_id = $${sumValues.length}::uuid`;
      }
      sumWhere += this.base.scopeSql(principal, 'k.client_id', sumValues);
      const counted = await queryWithMetaTenant(
        this.base.db,
        `SELECT k.verdict, count(*)::int AS n FROM meta_preflight_checks k WHERE ${sumWhere} GROUP BY k.verdict`,
        sumValues,
      );
      const summary: Record<string, number> = {};
      for (const row of counted.rows as Array<{ verdict: string; n: number }>) summary[row.verdict] = row.n;

      const cfgValues: unknown[] = [principal.tenantId];
      let cfgWhere = 'f.tenant_id = $1::uuid';
      if (clientId) {
        cfgValues.push(clientId);
        cfgWhere += ` AND f.client_id = $${cfgValues.length}::uuid`;
      }
      cfgWhere += this.base.scopeSql(principal, 'f.client_id', cfgValues);
      const config = await queryWithMetaTenant(
        this.base.db,
        `SELECT DISTINCT ON (f.client_id)
                f.client_id::text AS client_id, c.name AS client_name, f.industry, f.status,
                CASE WHEN f.allowed_domains IS NULL THEN NULL ELSE jsonb_array_length(f.allowed_domains) END AS domain_count,
                CASE WHEN f.allowed_locations IS NULL THEN NULL ELSE jsonb_array_length(f.allowed_locations) END AS location_count,
                f.created_at
         FROM meta_client_preflight_config f
         LEFT JOIN clients c ON c.id = f.client_id AND c.tenant_id = f.tenant_id
         WHERE ${cfgWhere}
         ORDER BY f.client_id, f.created_at DESC, f.id`,
        cfgValues,
      );

      const dictValues: unknown[] = [principal.tenantId];
      let dictWhere = 'd.tenant_id = $1::uuid';
      if (clientId) {
        dictValues.push(clientId);
        dictWhere += ` AND d.client_id = $${dictValues.length}::uuid`;
      }
      dictWhere += this.base.scopeSql(principal, 'd.client_id', dictValues);
      const dictionary = await queryWithMetaTenant(
        this.base.db,
        `SELECT d.client_id::text AS client_id, d.severity, count(*)::int AS terms
         FROM meta_preflight_dictionaries d
         WHERE ${dictWhere}
         GROUP BY d.client_id, d.severity
         ORDER BY d.client_id, d.severity`,
        dictValues,
      );

      return {
        ok: true,
        checks: (checks.rows as Array<Record<string, unknown>>).map((row) => ({ ...row, results: maskValue(row.results) })),
        summary,
        config: config.rows,
        dictionary: dictionary.rows,
        clients,
        access,
      };
    });
  }
}
