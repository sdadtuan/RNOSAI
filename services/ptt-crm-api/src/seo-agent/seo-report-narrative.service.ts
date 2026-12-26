import { Injectable } from '@nestjs/common';
import { BudgetCap, BudgetProvider, BudgetScope } from '../automation-engine/budget-guard.util';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoHttp, dispatchSeoHttp, redactSecrets } from './seo-http';
import { SEO_MODEL_OPENAI, costFromUsage, openaiEstimateUsd } from './seo-pricing';
import { SeoEnv, providerConfigured } from './seo-providers';
import { evaluateSeoAiBudget, seoAiBudgetMessage } from './seo-ai-budget';
import { seoOpenAiAuthHeader } from './seo-openai-key';
import { findFabricatedNumbers, withZeroFabricationGuard } from './seo-zero-fabricate';
import { itemExpiresAt } from './seo-approval.util';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { MonthlySnapshot, NarrativeSections } from './seo-monthly-report.types';
import {
  KPI_TARGET_NUMBERS,
  allowedNumberKeys,
  findUnverifiedNumbers,
  narrativeTexts,
  sanitizeNarrative,
  snapshotHash,
} from './seo-monthly-report.util';

export const NARRATIVE_NODE_KEY = 'seo_monthly_report_narrative';

export type NarrativeResult =
  | { status: 'created'; itemId: string; version: number; unverifiedNumbers: string[]; costUsd: number }
  | { status: 'pending_exists'; itemId: string; version: number }
  | { status: 'waiting_budget'; reason: string }
  | { status: 'provider_not_configured' }
  | { status: 'no_data' }
  | { status: 'failed'; error: string };

function toBudgetCap(row: Record<string, unknown>): BudgetCap {
  const daily = row.daily_cap_usd == null || row.daily_cap_usd === '' ? null : Number(row.daily_cap_usd);
  const monthly = row.monthly_cap_usd == null || row.monthly_cap_usd === '' ? null : Number(row.monthly_cap_usd);
  return {
    scope: String(row.scope) as BudgetScope,
    scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
    provider: String(row.provider) as BudgetProvider,
    dailyCapUsd: daily != null && Number.isFinite(daily) ? daily : null,
    monthlyCapUsd: monthly != null && Number.isFinite(monthly) ? monthly : null,
    active: row.active !== false,
  };
}

/** True when the snapshot holds at least one real number or row. A month with nothing is never sent to the model. */
export function snapshotHasData(snapshot: MonthlySnapshot): boolean {
  return Object.values(snapshot.kpis).some((v) => v != null)
    || snapshot.issues.length > 0
    || snapshot.geoTotal > 0
    || snapshot.proposals.length > 0
    || snapshot.topQueries.length > 0
    || snapshot.topPages.length > 0
    || snapshot.cwvTotal > 0;
}

/** What the model may see. Only values from the snapshot, nothing else from the database. */
export function promptSnapshot(snapshot: MonthlySnapshot): Record<string, unknown> {
  const count = (group: 'technical' | 'geo', status?: string) =>
    snapshot.issues.filter((i) => i.group === group && (status ? i.status === status : true)).length;
  return {
    customer: { name: snapshot.customer.name, domain: snapshot.customer.domain },
    period: { month: snapshot.period.month, from: snapshot.period.fromDate, to: snapshot.period.toDate },
    kpis_this_month: snapshot.kpis,
    kpis_previous_month: snapshot.previousKpis,
    search_console_windows: snapshot.gscWindows,
    top_queries: snapshot.topQueries,
    top_pages: snapshot.topPages,
    core_web_vitals: snapshot.cwv.map((r) => ({ url: r.url, performance: r.performance, lcp_ms: r.lcpMs, cls: r.cls, inp_ms: r.inpMs })),
    issues: {
      technical_total: count('technical'),
      technical_fixed: count('technical', 'Đã sửa') + count('technical', 'Đã xác minh'),
      geo_total: count('geo'),
      critical: snapshot.issues.filter((i) => i.severity === 'critical').length,
    },
    technical_score: snapshot.technicalAudit?.score ?? null,
    geo_checks: { total: snapshot.geoTotal, brand_mentioned: snapshot.geo.filter((g) => g.brandMentioned).length },
    proposals: {
      total: snapshot.proposals.length,
      approved: snapshot.proposals.filter((p) => p.status === 'Đã duyệt').length,
      rejected: snapshot.proposals.filter((p) => p.status === 'Từ chối').length,
    },
  };
}

export function buildNarrativePrompt(snapshot: MonthlySnapshot): { system: string; user: string } {
  const system = [
    'Bạn viết nhận xét báo cáo SEO hằng tháng cho khách hàng của công ty PTT, bằng tiếng Việt, giọng rõ ràng, thân thiện.',
    'Quy tắc bắt buộc:',
    '- Chỉ dùng các con số có trong JSON được cung cấp. Không tính thêm, không ước lượng, không làm tròn thành số khác.',
    '- Không bịa dữ kiện. Mục nào JSON không có dữ liệu thì để mảng rỗng hoặc bỏ trống, hoặc ghi "chưa có dữ liệu".',
    '- Chỉ nêu số liệu có trong JSON. Không tự ước lượng hay bịa con số.',
    '- Phần "pdf" dành cho chủ doanh nghiệp: câu ngắn, không dùng thuật ngữ kỹ thuật (không viết CWV, LCP, CTR, index, crawl...).',
    '- "done": tối đa 3 việc đã làm trong tháng, chỉ lấy từ dữ liệu. "next": tối đa 3 việc nên làm tháng sau.',
    '- "plan[].owner" chỉ là "PTT" hoặc "Khách hàng". "plan[].priority" là P1, P2 hoặc P3. "plan[].due_date" dạng YYYY-MM-DD thuộc tháng kế tiếp.',
    `- "kpi_targets[].kpi_no" chỉ thuộc ${JSON.stringify(KPI_TARGET_NUMBERS)}; "target" là số mục tiêu đề xuất.`,
    'Trả về duy nhất một đối tượng JSON với các khóa: summary_lines (≤5 chuỗi), cwv_comments (≤3), kpi_targets, plan (≤20 phần tử gồm task, kpi_affected, target, owner, due_date, priority, status, note), client_support (≤3), pdf { done, next, conclusions { gsc, cwv, issues, geo } }.',
  ].join('\n');
  const user = `Dữ liệu tháng ${snapshot.period.monthNum}/${snapshot.period.year} (JSON):\n${JSON.stringify(promptSnapshot(snapshot))}`;
  return { system: withZeroFabricationGuard(system), user };
}

export function summaryOf(sections: NarrativeSections): string | null {
  return sections.summary_lines[0] ?? null;
}

@Injectable()
export class SeoReportNarrativeService {
  /** Replaced in tests. Production goes through the paid-host allowlist. */
  http: SeoHttp = dispatchSeoHttp;
  env: SeoEnv = process.env;

  constructor(
    private readonly repo: SeoMonthlyReportRepository,
    private readonly agent: SeoAgentRepository,
    private readonly link: SeoLinkRepository,
  ) {}

  /** Checks a narrative against its snapshot: every number that is not in the snapshot is listed. */
  verify(sections: NarrativeSections, snapshot: MonthlySnapshot): string[] {
    const listed = findUnverifiedNumbers(narrativeTexts(sections), allowedNumberKeys(snapshot));
    const fabricated = findFabricatedNumbers(narrativeTexts(sections).join('\n'), promptSnapshot(snapshot));
    return [...new Set([...listed, ...fabricated])];
  }

  private async linkSpend(): Promise<{ dailyUsd: number; monthlyUsd: number }> {
    const reader = (this.link as { openaiSpend?: () => Promise<{ dailyUsd: number; monthlyUsd: number }> }).openaiSpend;
    if (typeof reader !== 'function') return { dailyUsd: 0, monthlyUsd: 0 };
    return reader.call(this.link);
  }

  private async recordBudgetAlerts(decision: ReturnType<typeof evaluateSeoAiBudget>): Promise<void> {
    const writer = (this.link as { recordAiBudgetEvent?: (input: { periodKind: string; periodKey: string; threshold: string; spendUsd: number }) => Promise<boolean> }).recordAiBudgetEvent;
    if (typeof writer !== 'function') return;
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    for (const alert of decision.alerts) {
      await writer.call(this.link, {
        periodKind: alert === 'daily_5' ? 'day' : 'month',
        periodKey: alert === 'daily_5' ? day : day.slice(0, 7),
        threshold: alert,
        spendUsd: alert === 'daily_5' ? decision.dailyUsd : decision.monthlyUsd,
      });
    }
  }

  async generate(input: {
    customerId: string;
    clientId: string | null;
    customerName: string | null;
    snapshot: MonthlySnapshot;
    actor: string | null;
  }): Promise<NarrativeResult> {
    const { snapshot } = input;
    if (!snapshotHasData(snapshot)) return { status: 'no_data' };

    const existing = (await this.repo.listNarratives(input.customerId, snapshot.period.month)).find((row) => row.status === 'pending');
    if (existing) return { status: 'pending_exists', itemId: existing.id, version: existing.version };

    if (!providerConfigured(this.env, 'openai')) return { status: 'provider_not_configured' };

    const spend = await this.linkSpend();
    const seoBudget = evaluateSeoAiBudget({
      monthlyUsd: spend.monthlyUsd,
      dailyUsd: spend.dailyUsd,
      nextCostUsd: 0.05,
      env: this.env,
    });
    if (!seoBudget.allow) return { status: 'waiting_budget', reason: seoAiBudgetMessage(seoBudget) };
    await this.recordBudgetAlerts(seoBudget);

    const prompt = buildNarrativePrompt(snapshot);
    const inputTokens = Math.ceil((prompt.system.length + prompt.user.length) / 3);
    const estimate = openaiEstimateUsd(inputTokens, 2000);
    const caps = (await this.agent.listBudgetCaps()).map(toBudgetCap);
    const reserved = await this.link.reserve({
      executionId: null,
      nodeKey: NARRATIVE_NODE_KEY,
      provider: 'openai',
      costUsd: estimate,
      customerId: input.customerId,
      projectId: null,
      caps,
    });
    if (!reserved.allow) return { status: 'waiting_budget', reason: reserved.reason ?? 'unconfigured' };
    const ledgerId = reserved.ledgerId;

    let costUsd = estimate;
    let content = '';
    try {
      const response = await this.http({
        url: 'https://api.openai.com/v1/chat/completions',
        method: 'POST',
        headers: { authorization: seoOpenAiAuthHeader(this.env), 'content-type': 'application/json' },
        body: JSON.stringify({
          model: SEO_MODEL_OPENAI,
          response_format: { type: 'json_object' },
          temperature: 0.2,
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
        }),
        timeoutMs: 60000,
      });
      if (response.status >= 400) {
        if (ledgerId) await this.link.release(ledgerId);
        return { status: 'failed', error: `llm_http_${response.status}` };
      }
      const json = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }>; usage?: Record<string, number> };
      costUsd = costFromUsage(json.usage, estimate);
      content = json.choices?.[0]?.message?.content ?? '';
    } catch (err) {
      if (ledgerId) await this.link.release(ledgerId);
      return { status: 'failed', error: redactSecrets(err instanceof Error ? err.message : 'llm_error').slice(0, 200) };
    }
    if (ledgerId) await this.link.settle(ledgerId, costUsd);

    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      return { status: 'failed', error: 'invalid_json' };
    }
    const sections = sanitizeNarrative(raw);
    const unverified = this.verify(sections, snapshot);
    const month = snapshot.period.month;
    const ttl = await this.agent.approvalTtlHours();
    const saved = await this.repo.insertDraft({
      customerId: input.customerId,
      clientId: input.clientId,
      month,
      title: `Nhận xét báo cáo tháng ${String(snapshot.period.monthNum).padStart(2, '0')}/${snapshot.period.year}${input.customerName ? ` · ${input.customerName}` : ''}`,
      summary: summaryOf(sections),
      payload: {
        report_month: month,
        snapshot_hash: snapshotHash(snapshot),
        sections,
        unverified_numbers: unverified,
        model: SEO_MODEL_OPENAI,
        source: 'ai',
        requested_by: input.actor,
        cost_usd: costUsd,
      },
      evidence: { kpis: snapshot.kpis, previous_kpis: snapshot.previousKpis },
      expiresAt: itemExpiresAt(new Date(), ttl ?? 0),
      actor: input.actor,
    });
    if (!saved.created) return { status: 'pending_exists', itemId: saved.id, version: saved.version };
    return { status: 'created', itemId: saved.id, version: saved.version, unverifiedNumbers: unverified, costUsd };
  }
}
