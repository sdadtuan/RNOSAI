import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertAutomationApprover } from '../automation-engine/automation-approver.util';
import { seoKeywordMappingEnabled } from './seo-report-flags';
import { isSeoReportPeriod } from './seo-report-inputs.flag';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { previousPeriod, suggestTargetUrl } from './seo-keyword-mapping';
import { SeoKeywordMappingRepository } from './seo-keyword-mapping.repository';

@Injectable()
export class SeoKeywordMappingService {
  constructor(
    private readonly repo: SeoKeywordMappingRepository,
    private readonly monthly: SeoMonthlyReportRepository,
  ) {}

  private assertEnabled(): void {
    if (!seoKeywordMappingEnabled()) {
      throw new NotFoundException({ error: 'seo_keyword_mapping_disabled', flag: 'SEO_KEYWORD_MAPPING_ENABLED' });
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

  async readForCustomer(customerId: string, period: string, scope: ClientScope) {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    if (!isSeoReportPeriod(period)) return { customerId, period, reason: 'kỳ không hợp lệ', rows: [], approved: [] };
    if (!(await this.repo.tableReady())) return { customerId, period, reason: 'bảng mapping chưa có', rows: [], approved: [] };
    const rows = await this.repo.list(customerId, period);
    const approved = rows.filter((row) => row.status === 'approved');
    return {
      customerId,
      period,
      reason: rows.length ? null : 'chưa có mapping trong kỳ',
      rows,
      approved,
    };
  }

  async readMappingForReport(customerId: string, period: string, scope: ClientScope) {
    const screen = await this.readForCustomer(customerId, period, scope);
    return { ...screen, rows: screen.approved };
  }

  async suggest(customerId: string, period: string, scope: ClientScope, actor: string) {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    if (!isSeoReportPeriod(period)) throw new BadRequestException({ error: 'invalid_period' });
    const siteId = await this.repo.siteId(customerId);
    if (!siteId) throw new NotFoundException({ error: 'seo_site_not_found' });
    const targets = await this.repo.rankTargets(siteId);
    for (const row of targets) {
      const gscPage = await this.repo.gscPage(siteId, row.keyword, period);
      const clusterTarget = await this.repo.clusterTarget(siteId, row.keyword);
      const suggestion = suggestTargetUrl({ rankTarget: row.targetUrl, gscPage, clusterTarget });
      await this.repo.upsertSuggestion({
        customerId, siteId, period, keyword: row.keyword, suggestedUrl: suggestion.url, source: suggestion.source, actor,
      });
    }
    return this.readForCustomer(customerId, period, scope);
  }

  async confirm(id: string, targetUrl: string, scope: ClientScope, actor: string) {
    this.assertEnabled();
    const current = await this.repo.get(id);
    if (!current) throw new NotFoundException({ error: 'mapping_not_found' });
    await this.assertCustomer(current.customer_id, scope);
    if (!targetUrl.trim()) throw new BadRequestException({ error: 'target_url_required' });
    return this.repo.confirm(id, targetUrl.trim(), actor);
  }

  async decide(id: string, status: 'approved' | 'rejected', scope: ClientScope, actor: string, position: string | null) {
    this.assertEnabled();
    assertAutomationApprover(position, 'ceo_or_mkl_required');
    const current = await this.repo.get(id);
    if (!current) throw new NotFoundException({ error: 'mapping_not_found' });
    await this.assertCustomer(current.customer_id, scope);
    if (status === 'approved' && current.status !== 'confirmed') {
      throw new BadRequestException({ error: 'mapping_not_confirmed' });
    }
    await this.repo.decide(id, status, actor);
    return { id, status };
  }

  async copyPrevious(customerId: string, period: string, scope: ClientScope, actor: string) {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    const from = previousPeriod(period);
    if (!from) throw new BadRequestException({ error: 'invalid_period' });
    const copied = await this.repo.copyPeriod(customerId, from, period, actor);
    return { copied, fromPeriod: from, entered_by: actor };
  }

  async keywordSources(customerId: string, keywords: string[], scope: ClientScope) {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    return this.repo.keywordSources(keywords);
  }
}
