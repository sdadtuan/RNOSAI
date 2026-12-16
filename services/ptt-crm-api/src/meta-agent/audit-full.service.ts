import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { queryWithMetaTenant, runWithMetaTenant } from '../meta-alerts/meta-tenant-scope';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { buildAuditPdf, publicAuditLines } from './audit-pdf';
import { maskText } from './meta-agent-log-mask';
import { C20_CAPS, C20_FLAGS, Gate, MetaConsoleBase } from './meta-console.base';

const SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'info']);
const CODE_RE = /^AUD-\d{2}$/;
const LIMIT = 500;
/** Text the Python rules write when a threshold is still blank (ptt_meta/audit_rules.py `_unconfigured`). */
export const UNCONFIGURED_EVIDENCE = 'chưa cấu hình';

type FindingRow = { id: string; code: string; severity: string; object_id: string; evidence: unknown; created_at: string };

/**
 * Full audit page. Findings and the health score are written by ptt_meta/audit_rules.py; this service
 * shows them and turns them into a PDF. It does not run a rule.
 *
 * meta_audit_findings has NO client_id column, so a finding cannot be tied to one client. Until a
 * migration adds it (open question), only tenant-wide roles may see findings. Anyone who sees only
 * assigned clients gets 403 `audit_scope_tenant_only`, not an empty list that looks like "no findings".
 */
@Injectable()
export class AuditFullService {
  constructor(private readonly base: MetaConsoleBase) {}

  private gate(staff: StaffJwtPayload | undefined, cap: string): Promise<Gate> {
    return this.base.authorize(staff, C20_FLAGS.audit, 'audit_full_disabled', cap);
  }

  private async load(tenantId: string, filter: { severity?: string; code?: string }) {
    const values: unknown[] = [tenantId];
    let where = 'tenant_id = $1::uuid';
    if (filter.severity) {
      values.push(filter.severity);
      where += ` AND lower(severity) = $${values.length}`;
    }
    if (filter.code) {
      values.push(filter.code);
      where += ` AND code = $${values.length}`;
    }
    const found = await queryWithMetaTenant(
      this.base.db,
      `SELECT id::text AS id, code, severity, object_id, evidence, created_at
       FROM meta_audit_findings WHERE ${where}
       ORDER BY created_at DESC, id LIMIT ${LIMIT}`,
      values,
    );
    return found.rows as FindingRow[];
  }

  private validate(query: { severity?: string; code?: string }) {
    const severity = (query.severity ?? '').trim().toLowerCase();
    const code = (query.code ?? '').trim().toUpperCase();
    if (severity && !SEVERITIES.has(severity)) throw new BadRequestException({ error: 'severity_unknown' });
    if (code && !CODE_RE.test(code)) throw new BadRequestException({ error: 'code_invalid' });
    return { severity, code };
  }

  private tenantOnly(principalTenantWide: boolean): void {
    if (!principalTenantWide) throw new ForbiddenException({ error: 'audit_scope_tenant_only' });
  }

  async findings(staff: StaffJwtPayload | undefined, query: { severity?: string; code?: string } = {}) {
    const gate = await this.gate(staff, C20_CAPS.auditView);
    if ('error' in gate) return { ok: false, error: gate.error };
    const { principal } = gate;
    this.tenantOnly(principal.tenantWide);
    const filter = this.validate(query);
    return runWithMetaTenant(principal.tenantId, async () => {
      const rows = await this.load(principal.tenantId, filter);
      const health = await queryWithMetaTenant(
        this.base.db,
        `SELECT score::text AS score, by_group, rank_label, created_at
         FROM meta_health_scores WHERE tenant_id = $1::uuid ORDER BY created_at DESC LIMIT 1`,
        [principal.tenantId],
      );
      return {
        ok: true,
        findings: rows.map((row) => {
          const evidence = String((row.evidence as { evidence?: unknown } | null)?.evidence ?? '');
          return {
            id: row.id,
            code: row.code,
            severity: row.severity,
            object_id: row.object_id,
            evidence: maskText(evidence),
            // The rule has no threshold yet (Q-N8): show "Chưa chốt", never a pass.
            unconfigured: evidence.trim() === UNCONFIGURED_EVIDENCE,
            created_at: row.created_at,
          };
        }),
        health: health.rows[0] ?? null,
        truncated: rows.length >= LIMIT,
        access: { scope: 'tenant', can_export: principal.caps.has(C20_CAPS.auditExport) },
      };
    });
  }

  async pdf(staff: StaffJwtPayload | undefined, query: { severity?: string; code?: string } = {}) {
    const gate = await this.gate(staff, C20_CAPS.auditExport);
    if ('error' in gate) return { error: gate.error } as const;
    const { principal } = gate;
    this.tenantOnly(principal.tenantWide);
    const filter = this.validate(query);
    return runWithMetaTenant(principal.tenantId, async () => {
      const rows = await this.load(principal.tenantId, filter);
      const lines = publicAuditLines(
        rows.map((row) => ({
          code: row.code,
          severity: row.severity,
          object_id: row.object_id,
          evidence: String((row.evidence as { evidence?: unknown } | null)?.evidence ?? ''),
        })),
      );
      return { buffer: await buildAuditPdf(lines), filename: 'meta-audit.pdf' } as const;
    });
  }
}
