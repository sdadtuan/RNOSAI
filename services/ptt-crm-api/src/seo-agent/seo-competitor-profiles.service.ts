import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { seoCompetitorEnabled } from './seo-report-flags';
import {
  COMPETITOR_GROUPS,
  CompetitorProfileRow,
  SeoCompetitorProfilesRepository,
} from './seo-competitor-profiles.repository';

export interface CompetitorScreen {
  customerId: string;
  period: string;
  flagOn: boolean;
  label: string;
  reason: string | null;
  rows: CompetitorProfileRow[];
  comparison: CompetitorProfileRow[];
}

const MISSING = 'Chưa có dữ liệu';

@Injectable()
export class SeoCompetitorProfilesService {
  constructor(
    private readonly repo: SeoCompetitorProfilesRepository,
    private readonly monthly: SeoMonthlyReportRepository,
  ) {}

  private assertEnabled(): void {
    if (!seoCompetitorEnabled()) {
      throw new NotFoundException({ error: 'seo_competitor_disabled', flag: 'SEO_COMPETITOR_ENABLED' });
    }
  }

  private async assertCustomer(customerId: string, scope: ClientScope): Promise<void> {
    if (!/^[1-9]\d*$/.test(customerId)) throw new BadRequestException({ error: 'invalid_customer_id' });
    const customer = await this.monthly.customerSites(customerId);
    if (!customer) throw new NotFoundException({ error: 'seo_customer_not_found', customer_id: customerId });
    if (!scope.restricted) return;
    if (!customer.sites.some((site) => assertClientAllowed(site.clientId, scope))) {
      throw new ForbiddenException({ error: 'client_scope_denied' });
    }
  }

  private assertId(id: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new BadRequestException({ error: 'invalid_competitor_id' });
    }
  }

  /** Screen and report share this reader. Comparison uses only approved active profiles. */
  async readForCustomer(customerId: string, period: string, scope: ClientScope): Promise<CompetitorScreen> {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    if (!(await this.repo.tableReady())) {
      return empty(customerId, period, 'bảng hồ sơ đối thủ chưa có');
    }
    const rows = await this.repo.list(customerId);
    const comparison = rows.filter((row) => row.active && row.approval_status === 'approved');
    if (rows.length === 0) return { ...empty(customerId, period, 'chưa nhập hồ sơ đối thủ'), rows, comparison };
    return {
      customerId,
      period,
      flagOn: true,
      label: comparison.length ? 'hồ sơ đối thủ' : MISSING,
      reason: comparison.length ? null : 'chưa có hồ sơ đối thủ đã duyệt',
      rows,
      comparison,
    };
  }

  async readProfilesForReport(customerId: string, period: string, scope: ClientScope): Promise<CompetitorScreen> {
    return this.readForCustomer(customerId, period, scope);
  }

  async importFromSite(customerId: string, scope: ClientScope, actor: string) {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    if (!(await this.repo.tableReady())) throw new BadRequestException({ error: 'seo_competitor_schema_missing' });
    const site = await this.repo.siteForCustomer(customerId);
    if (!site) throw new NotFoundException({ error: 'seo_site_not_found', customer_id: customerId });
    const created: CompetitorProfileRow[] = [];
    for (const item of competitorEntries(site.competitors)) {
      const row = await this.repo.insertIfAbsent({
        customerId,
        siteId: site.siteId,
        domain: item.domain,
        name: item.name,
        source: 'onboarding',
        actor,
      });
      if (row) created.push(row);
    }
    return { created: created.length, rows: await this.repo.list(customerId) };
  }

  async create(body: Record<string, unknown>, scope: ClientScope, actor: string) {
    this.assertEnabled();
    const customerId = String(body.customer_id ?? '');
    await this.assertCustomer(customerId, scope);
    const domain = normalizeDomain(String(body.domain ?? ''));
    if (!domain) throw new BadRequestException({ error: 'invalid_domain' });
    const group = String(body.competitor_group ?? 'trực tiếp');
    if (!(COMPETITOR_GROUPS as readonly string[]).includes(group)) {
      throw new BadRequestException({ error: 'invalid_competitor_group' });
    }
    const site = await this.repo.siteForCustomer(customerId);
    const row = await this.repo.insertIfAbsent({
      customerId,
      siteId: site?.siteId ?? null,
      domain,
      name: String(body.name ?? domain),
      source: 'manual',
      actor,
      competitorGroup: group,
      selectionReason: String(body.selection_reason ?? ''),
      notes: String(body.notes ?? ''),
    });
    if (!row) throw new BadRequestException({ error: 'competitor_domain_exists' });
    return row;
  }

  async update(id: string, body: Record<string, unknown>, scope: ClientScope, actor: string) {
    this.assertEnabled();
    this.assertId(id);
    const current = await this.repo.get(id);
    if (!current) throw new NotFoundException({ error: 'competitor_not_found' });
    await this.assertCustomer(current.customer_id, scope);
    const group = body.competitor_group == null ? current.competitor_group : String(body.competitor_group);
    if (!(COMPETITOR_GROUPS as readonly string[]).includes(group)) {
      throw new BadRequestException({ error: 'invalid_competitor_group' });
    }
    const row = await this.repo.update(id, {
      name: body.name == null ? current.name : String(body.name),
      competitorGroup: group,
      selectionReason: body.selection_reason == null ? current.selection_reason : String(body.selection_reason),
      notes: body.notes == null ? current.notes : String(body.notes),
      actor,
    });
    if (!row) throw new NotFoundException({ error: 'competitor_not_found' });
    return row;
  }

  async decide(id: string, decision: 'approved' | 'rejected', scope: ClientScope, actor: string, positionCode: string | null) {
    this.assertEnabled();
    this.assertId(id);
    assertAutomationApprover(positionCode, 'ceo_or_mkl_required');
    const current = await this.repo.get(id);
    if (!current) throw new NotFoundException({ error: 'competitor_not_found' });
    await this.assertCustomer(current.customer_id, scope);
    const row = await this.repo.decide(id, decision, actor);
    if (!row) throw new NotFoundException({ error: 'competitor_not_found' });
    return row;
  }
}

function empty(customerId: string, period: string, reason: string): CompetitorScreen {
  return { customerId, period, flagOn: true, label: MISSING, reason, rows: [], comparison: [] };
}

export function normalizeDomain(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(value) ? value : '';
}

export function competitorEntries(raw: unknown): Array<{ name: string; domain: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ name: string; domain: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { name?: unknown; domain?: unknown; domains?: unknown };
    const domainRaw = typeof row.domain === 'string' ? row.domain : Array.isArray(row.domains) ? String(row.domains[0] ?? '') : '';
    const domain = normalizeDomain(domainRaw);
    if (!domain) continue;
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : domain;
    out.push({ name, domain });
  }
  return out;
}
