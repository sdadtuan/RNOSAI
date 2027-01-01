import { SeoNodeType } from './seo-providers';

/**
 * Workflow step budget for a crawl. Each batch of 5 URLs is given 4 seconds,
 * plus 20 seconds of margin for robots.txt, sitemaps, and scoring.
 * The per-URL HTTP timeout stays 20 seconds and is not this number.
 */
export function crawlNodeTimeoutMs(maxUrls: number): number {
  const urls = Math.max(1, Math.trunc(maxUrls) || 500);
  return Math.ceil(urls / 5) * 4000 + 20_000;
}

export interface SeoTemplateNode {
  nodeKey: string;
  nodeType: 'trigger' | 'approval' | 'condition' | SeoNodeType;
  config: Record<string, unknown>;
  nextNodeKey: string | null;
  sortOrder: number;
}

export interface SeoTemplate {
  code: string;
  name: string;
  group: string;
  triggerType: 'schedule' | 'manual';
  cron: string | null;
  summary: string;
  nodes: SeoTemplateNode[];
}

export interface InstantiatedSeoWorkflow {
  status: 'draft';
  activates: false;
  name: string;
  triggerType: 'schedule' | 'manual';
  definition: Record<string, unknown>;
  nodes: SeoTemplateNode[];
}

const paid = (provider: string, cost: number, extra: Record<string, unknown> = {}) => ({
  billable: true,
  provider,
  estimated_cost_usd: cost,
  timeout_ms: 20000,
  retry_max: 2,
  retry_base_ms: 1000,
  ...extra,
});

/** Measurement workflows store data. They do not wait for an approval node. */
function measure(workType: SeoNodeType, config: Record<string, unknown>): SeoTemplateNode[] {
  return [
    { nodeKey: 'trigger_1', nodeType: 'trigger', config: {}, nextNodeKey: 'work_1', sortOrder: 0 },
    { nodeKey: 'work_1', nodeType: workType, config, nextNodeKey: null, sortOrder: 1 },
  ];
}

function chain(workType: SeoNodeType, config: Record<string, unknown>, approvalTitle: string): SeoTemplateNode[] {
  return [
    { nodeKey: 'trigger_1', nodeType: 'trigger', config: {}, nextNodeKey: 'work_1', sortOrder: 0 },
    { nodeKey: 'work_1', nodeType: workType, config, nextNodeKey: 'approval_1', sortOrder: 1 },
    {
      nodeKey: 'approval_1',
      nodeType: 'approval',
      config: { title: approvalTitle, summary: 'Duyệt chỉ ghi nhận quyết định, không sửa website.' },
      nextNodeKey: null,
      sortOrder: 2,
    },
  ];
}

export const SEO_TEMPLATES: SeoTemplate[] = [
  { code: 'WF01', name: 'WF01 Crawl sitemap và audit kỹ thuật', group: 'Thu thập & audit', triggerType: 'schedule', cron: '0 1 * * 1', summary: 'Sitemap, status, meta, canonical, noindex, robots, trang mồ côi.', nodes: measure('seo_site_crawl', { timeout_ms: 60000, retry_max: 2 }) },
  { code: 'WF02', name: 'WF02 PageSpeed và Core Web Vitals', group: 'Thu thập & audit', triggerType: 'schedule', cron: '0 6 * * *', summary: 'PageSpeed Insights cho trang trọng điểm.', nodes: measure('seo_pagespeed', paid('pagespeed', 0)) },
  { code: 'WF03', name: 'WF03 Audit on-page bằng LLM', group: 'Thu thập & audit', triggerType: 'schedule', cron: '0 2 * * 3', summary: 'Đề xuất on-page, không tự sửa trang.', nodes: chain('seo_onpage_audit', paid('openai', 0.02), 'Duyệt đề xuất on-page') },
  { code: 'WF04', name: 'WF04 Google Search Console', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '30 7 * * *', summary: 'Kéo số liệu GSC. Không cào SERP.', nodes: measure('seo_gsc_pull', paid('gsc', 0)) },
  { code: 'WF05', name: 'WF05 GEO trên AI', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '0 3 * * 1', summary: 'Hỏi LLM các prompt GEO, dò nhắc thương hiệu và trích dẫn.', nodes: measure('seo_geo_visibility', { ...paid('all', 0.05), engines: ['openai', 'gemini', 'perplexity'] }) },
  { code: 'WF06', name: 'WF06 Audit GEO on-site', group: 'Thu thập & audit', triggerType: 'schedule', cron: '0 2 * * 2', summary: 'Schema, sameAs, FAQ, robots của bot AI. Chi phí 0.', nodes: measure('seo_geo_onsite', { timeout_ms: 20000, retry_max: 2 }) },
  { code: 'WF07', name: 'WF07 Điều phối agent', group: 'Báo cáo & điều phối', triggerType: 'manual', cron: null, summary: 'Điểm vào thủ công. Không gọi API trả phí.', nodes: [
    { nodeKey: 'trigger_1', nodeType: 'trigger', config: { event: 'manual' }, nextNodeKey: 'gate_1', sortOrder: 0 },
    { nodeKey: 'gate_1', nodeType: 'condition', config: { path: 'command', op: 'exists' }, nextNodeKey: null, sortOrder: 1 },
  ] },
  { code: 'WF08', name: 'WF08 Báo cáo tuần', group: 'Báo cáo & điều phối', triggerType: 'schedule', cron: '0 8 * * 1', summary: 'Báo cáo từ dữ liệu đã lưu trong CRM.', nodes: chain('seo_weekly_report', { timeout_ms: 20000 }, 'Duyệt báo cáo tuần') },
  { code: 'WF09', name: 'WF09 Chặn ngân sách', group: 'Báo cáo & điều phối', triggerType: 'manual', cron: null, summary: 'BudgetGuard của engine. Template này không gọi API.', nodes: [
    { nodeKey: 'trigger_1', nodeType: 'trigger', config: {}, nextNodeKey: 'note_1', sortOrder: 0 },
    { nodeKey: 'note_1', nodeType: 'condition', config: { path: 'budget', op: 'exists', else_node_key: null }, nextNodeKey: null, sortOrder: 1 },
  ] },
  { code: 'WF10', name: 'WF10 Cổng duyệt', group: 'Báo cáo & điều phối', triggerType: 'manual', cron: null, summary: 'CEO hoặc Marketing Leader ghi nhận duyệt hoặc từ chối.', nodes: [
    { nodeKey: 'trigger_1', nodeType: 'trigger', config: {}, nextNodeKey: 'approval_1', sortOrder: 0 },
    { nodeKey: 'approval_1', nodeType: 'approval', config: { title: 'Duyệt đề xuất SEO', summary: 'Không sửa website.' }, nextNodeKey: null, sortOrder: 1 },
  ] },
  { code: 'WF11', name: 'WF11 Brief và bản nháp', group: 'Đề xuất nội dung', triggerType: 'schedule', cron: '0 2 * * 4', summary: 'Brief và bản nháp Markdown. Không đăng bài.', nodes: chain('seo_content_brief', paid('openai', 0.05, { also: 'dataforseo' }), 'Duyệt brief nội dung') },
  { code: 'WF12', name: 'WF12 Nghiên cứu từ khoá', group: 'Đề xuất nội dung', triggerType: 'schedule', cron: '0 4 1 * *', summary: 'DataForSEO + gom cụm cosine 0,78 hoặc Jaccard.', nodes: chain('seo_keyword_research', paid('dataforseo', 0.02), 'Duyệt cụm từ khoá') },
  { code: 'WF13', name: 'WF13 Schema JSON-LD', group: 'Đề xuất nội dung', triggerType: 'schedule', cron: '0 3 * * 2', summary: 'JSON-LD chỉ từ hồ sơ thật. Không dùng LLM.', nodes: chain('seo_schema_proposal', { timeout_ms: 15000 }, 'Duyệt schema JSON-LD') },
  { code: 'WF14', name: 'WF14 Gợi ý link nội bộ', group: 'Đề xuất nội dung', triggerType: 'schedule', cron: '30 2 * * 1', summary: 'Trang mồ côi, 3–5 trang nguồn.', nodes: chain('seo_internal_links', { timeout_ms: 20000 }, 'Duyệt link nội bộ') },
  { code: 'WF15', name: 'WF15 Thứ hạng DataForSEO', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '0 5 * * 1', summary: 'Google Việt Nam, location 2704, ngôn ngữ vi, desktop, top 30. Không cào Google.', nodes: measure('seo_rank_tracking', paid('dataforseo', 0.02)) },
  { code: 'WF16', name: 'WF16 Lập chỉ mục', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '0 4 * * *', summary: 'Sitemaps API và URL Inspection. Chỉ chạy khi SEO_GSC_INDEX_ENABLED bật. Bản nháp.', nodes: measure('seo_index_coverage', paid('gsc', 0)) },
  { code: 'WF17', name: 'WF17 Đối thủ & liên kết', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '0 6 2 * *', summary: 'Backlink DataForSEO, lưu lượng ước tính và keyword gap. Chỉ chạy khi SEO_COMPETITOR_ENABLED bật. Bản nháp.', nodes: measure('seo_competitor_links', paid('dataforseo', 0.02)) },
  { code: 'WF20', name: 'WF20 Xu hướng tìm kiếm', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '0 6 3 * *', summary: 'Google Trends qua DataForSEO, tối đa 5 từ khoá. Chỉ chạy khi SEO_TRENDS_ENABLED bật. Bản nháp.', nodes: measure('seo_trends', paid('dataforseo', 0.02)) },
  { code: 'WF18', name: 'WF18 AI Overview', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '0 4 * * 3', summary: 'SERP DataForSEO với AI Overview, tối đa 20 prompt GEO. Chỉ chạy khi SEO_AI_OVERVIEW_ENABLED bật. Bản nháp.', nodes: measure('seo_ai_overview_check', paid('dataforseo', 0.004)) },
  { code: 'WF21', name: 'WF21 GSC AI tạo sinh', group: 'Theo dõi & GEO', triggerType: 'schedule', cron: '30 6 * * *', summary: 'Search Analytics scope generativeAi, tổng site và theo trang. Chỉ chạy khi SEO_GSC_AI_ENABLED bật. Bản nháp.', nodes: measure('seo_gsc_ai_pull', paid('gsc', 0)) },
];

export function findSeoTemplate(code: string): SeoTemplate | null {
  return SEO_TEMPLATES.find((template) => template.code === code.toUpperCase()) ?? null;
}

/** Instantiating never activates. A requested active status is ignored. */
export function instantiateSeoTemplate(
  template: SeoTemplate,
  input: {
    customerId: string;
    customerName?: string | null;
    projectId: string | null;
    clientId: string | null;
    siteId: string | null;
    requestedStatus?: string;
    maxUrls?: number;
  },
): InstantiatedSeoWorkflow {
  const customerLabel = input.customerName?.trim() || input.customerId;
  return {
    status: 'draft',
    activates: false,
    name: `${template.name} · ${customerLabel}`,
    triggerType: template.triggerType,
    definition: {
      seo_agent: true,
      template_code: template.code,
      cron: template.cron,
      trigger_event: 'manual',
      customer_id: input.customerId,
      project_id: input.projectId,
      client_id: input.clientId,
      site_id: input.siteId,
      requested_status_ignored: input.requestedStatus && input.requestedStatus !== 'draft' ? input.requestedStatus : null,
    },
    nodes: template.nodes.map((node) => ({
      ...node,
      config: {
        ...node.config,
        site_id: input.siteId,
        customer_id: input.customerId,
        project_id: input.projectId,
        ...(node.nodeType === 'seo_site_crawl' ? { timeout_ms: crawlNodeTimeoutMs(input.maxUrls ?? 500), max_urls: input.maxUrls ?? 500 } : {}),
      },
    })),
  };
}
