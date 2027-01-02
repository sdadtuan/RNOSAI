import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { SeoHttp } from './seo-http';
import { SEO_ENV_KEYS, SeoEnv } from './seo-providers';
import { DATAFORSEO_USD_PER_TASK } from './seo-pricing';
import { seoCompetitorEnabled } from './seo-report-flags';
import { isSeoReportPeriod } from './seo-report-inputs.flag';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { ClientScope, assertClientAllowed } from './seo-scope.util';
import { SeoCompetitorProfilesRepository } from './seo-competitor-profiles.repository';
import { normalizeDomain } from './seo-competitor-profiles.service';
import { domainInTop10, keywordGaps, parseTrafficEtv, TRAFFIC_LABEL } from './seo-competitor-metrics';
import { SeoCompetitorMetricsRepository } from './seo-competitor-metrics.repository';
import { BudgetGate } from './seo-backlinks.service';

@Injectable()
export class SeoCompetitorMetricsService {
  constructor(
    private readonly repo: SeoCompetitorMetricsRepository,
    private readonly profiles: SeoCompetitorProfilesRepository,
    private readonly inputs: SeoReportInputsRepository,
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

  async readForCustomer(customerId: string, period: string, scope: ClientScope) {
    this.assertEnabled();
    await this.assertCustomer(customerId, scope);
    return this.readStored(customerId, period);
  }

  async readMetricsForReport(customerId: string, period: string, scope: ClientScope) {
    return this.readForCustomer(customerId, period, scope);
  }

  async readStored(customerId: string, period: string) {
    if (!isSeoReportPeriod(period)) {
      return { customerId, period, gapReason: 'kỳ không hợp lệ', trafficReason: 'kỳ không hợp lệ', gaps: [], traffic: [], ranks: [] };
    }
    if (!(await this.repo.tablesReady())) {
      return { customerId, period, gapReason: 'bảng GĐ2-C chưa có', trafficReason: 'bảng GĐ2-C chưa có', gaps: [], traffic: [], ranks: [] };
    }
    const site = await this.profiles.siteForCustomer(customerId);
    const ranks = site ? await this.repo.latestRanks(site.siteId, period) : [];
    const approved = (await this.profiles.list(customerId)).filter((row) => row.approval_status === 'approved' && row.active);
    const approvedDomains = new Set(approved.map((row) => row.domain));
    const gaps = (await this.repo.listGaps(customerId, period)).filter((row) => approvedDomains.has(row.competitor_domain));
    const traffic = await this.repo.listTraffic(customerId, period);
    const status = (await this.inputs.listSourceStatus(customerId, period)).find((row) => row.source === 'dataforseo_labs_traffic');
    const clientDomain = site ? (normalizeDomain(site.domain) || site.domain) : '';
    const rankRows = ranks.map((row) => ({
      keyword: row.keyword,
      client_rank: row.rank,
      check_date: row.checkDate,
      competitors: approved
        .map((profile) => {
          const position = domainInTop10(row.top10, profile.domain);
          return position != null ? { domain: profile.domain, position } : null;
        })
        .filter((item): item is { domain: string; position: number } => item != null),
      source: 'seo_agent_rank_history',
      client_domain: clientDomain,
    }));
    return {
      customerId,
      period,
      clientDomain: clientDomain || null,
      gapReason: ranks.length === 0 ? 'chưa có lần kiểm thứ hạng trong kỳ' : (gaps.length ? null : 'không có keyword gap trong kỳ'),
      trafficReason: traffic.length ? null : (status?.status === 'vượt ngân sách' ? 'vượt ngân sách' : 'chưa có lưu lượng ước tính trong kỳ'),
      trafficLabel: TRAFFIC_LABEL,
      gaps,
      traffic,
      ranks: rankRows,
    };
  }

  async runJob(input: { customerId: string; period: string; env: SeoEnv; http: SeoHttp; budget?: BudgetGate }) {
    if (!seoCompetitorEnabled()) return { status: 'tắt cờ', reason: 'SEO_COMPETITOR_ENABLED', costUsd: 0 };
    if (!(await this.repo.tablesReady())) return { status: 'lỗi nguồn', reason: 'bảng GĐ2-C chưa có', costUsd: 0 };
    const site = await this.profiles.siteForCustomer(input.customerId);
    if (!site) return { status: 'lỗi nguồn', reason: 'chưa có site', costUsd: 0 };
    const approved = (await this.profiles.list(input.customerId)).filter((row) => row.active && row.approval_status === 'approved');
    const ranks = await this.repo.latestRanks(site.siteId, input.period);
    const clientDomain = normalizeDomain(site.domain) || site.domain;
    const gaps = ranks.flatMap((row) => keywordGaps({
      keyword: row.keyword,
      clientDomain,
      clientRank: row.rank,
      top10: row.top10,
      approvedDomains: approved.map((item) => item.domain),
      checkDate: row.checkDate,
    }));
    await this.repo.replaceGaps(input.customerId, site.siteId, input.period, gaps);

    const domains = [clientDomain, ...approved.map((row) => row.domain)];
    let costUsd = 0;
    const login = String(input.env[SEO_ENV_KEYS.dataforseoLogin] || '');
    const password = String(input.env[SEO_ENV_KEYS.dataforseoPassword] || '');
    for (const domain of domains) {
      const gate = input.budget ? await input.budget(DATAFORSEO_USD_PER_TASK) : { allow: true };
      if (!gate.allow) {
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId, period: input.period, source: 'dataforseo_labs_traffic', status: 'vượt ngân sách', reason: gate.reason || 'vượt ngân sách',
        });
        return { status: 'vượt ngân sách', reason: 'vượt ngân sách', costUsd };
      }
      if (!login || !password) {
        if (gate.release) await gate.release();
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId, period: input.period, source: 'dataforseo_labs_traffic', status: 'lỗi nguồn', reason: 'provider_not_configured',
        });
        return { status: 'lỗi nguồn', reason: 'provider_not_configured', costUsd };
      }
      let response;
      try {
        response = await input.http({
          url: 'https://api.dataforseo.com/v3/dataforseo_labs/google/domain_rank_overview/live',
          method: 'POST',
          headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
          body: JSON.stringify([{ target: domain, location_code: 2704, language_code: 'vi' }]),
          timeoutMs: 20000,
        });
      } catch (err) {
        if (gate.release) await gate.release();
        const reason = err instanceof Error ? err.message : 'lỗi nguồn';
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId, period: input.period, source: 'dataforseo_labs_traffic', status: 'lỗi nguồn', reason,
        });
        return { status: 'lỗi nguồn', reason, costUsd };
      }
      const parsed = parseTrafficEtv(response.body);
      const callCost = parsed.costUsd ?? DATAFORSEO_USD_PER_TASK;
      if (gate.settle) await gate.settle(callCost);
      costUsd += callCost;
      if (response.status >= 400 || parsed.etv == null) {
        await this.inputs.upsertSourceStatus({
          customerId: input.customerId, period: input.period, source: 'dataforseo_labs_traffic', status: 'lỗi nguồn', reason: 'thiếu organic.etv',
        });
        return { status: 'lỗi nguồn', reason: 'thiếu organic.etv', costUsd };
      }
      await this.repo.upsertTraffic(input.customerId, input.period, domain, parsed.etv);
    }
    await this.inputs.upsertSourceStatus({
      customerId: input.customerId, period: input.period, source: 'dataforseo_labs_traffic', status: 'ok', reason: '',
    });
    return { status: 'ok', reason: '', costUsd };
  }
}
