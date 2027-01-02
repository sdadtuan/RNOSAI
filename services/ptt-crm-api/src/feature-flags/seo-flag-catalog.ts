/** SEO report flags managed on /crm/ceo/feature-flags. The array order is the enable-all order. */

export type SeoRequirement =
  | { kind: 'table'; migration: string; table: string }
  | { kind: 'columns'; migration: string; table: string; columns: string[] }
  | { kind: 'trigger'; migration: string; table: string; trigger: string }
  | { kind: 'source_status'; migration: string }
  | { kind: 'node_types'; nodeTypes: string[] }
  | { kind: 'credential'; provider: 'gsc' | 'pagespeed' | 'dataforseo'; hint: string }
  | { kind: 'ga4_token' | 'ga4_client' | 'ga4_sync' | 'ga4_job' | 'draft_cron' }
  | { kind: 'workflow'; code: string }
  | { kind: 'flag'; flag: string; hint: string };

export interface SeoFlagDef {
  name: string;
  phase: 'GĐ1' | 'GĐ2' | 'GĐ3' | 'GĐ4';
  label: string;
  description: string;
  screens: string[];
  workflows: string[];
  requirements: SeoRequirement[];
}

const tables = (migration: string, ...names: string[]): SeoRequirement[] => names.map((table) => ({ kind: 'table', migration, table }));
const columns = (migration: string, table: string, ...names: string[]): SeoRequirement => ({ kind: 'columns', migration, table, columns: names });
const node = (...nodeTypes: string[]): SeoRequirement => ({ kind: 'node_types', nodeTypes });
const workflow = (code: string): SeoRequirement => ({ kind: 'workflow', code });
const dep = (flag: string, hint: string): SeoRequirement => ({ kind: 'flag', flag, hint });
const dataforseo = (hint: string): SeoRequirement => ({ kind: 'credential', provider: 'dataforseo', hint });
const gsc = (hint: string): SeoRequirement => ({ kind: 'credential', provider: 'gsc', hint });
const budgetStatus: SeoRequirement = { kind: 'source_status', migration: 'gd2a' };

const REPORT_NODE_TYPES = ['seo_index_coverage', 'seo_competitor_links', 'seo_trends', 'seo_ai_overview_check', 'seo_gsc_ai_pull'];

const SOURCES: SeoFlagDef[] = [
  {
    name: 'SEO_REPORT_MANUAL_INPUTS_ENABLED', phase: 'GĐ1', label: 'Dữ liệu nhập tay',
    description: 'Mở tab nhập và duyệt dữ liệu nhập tay cho báo cáo tháng.',
    screens: ['MH20'], workflows: [],
    requirements: tables('gd1a', 'seo_report_manual_inputs', 'seo_report_source_status'),
  },
  {
    name: 'SEO_GSC_INDEX_ENABLED', phase: 'GĐ1', label: 'Lập chỉ mục GSC',
    description: 'Đọc Sitemaps API và URL Inspection, hiện tab lập chỉ mục và KPI 11–12.',
    screens: ['MH04'], workflows: ['WF16'],
    requirements: [
      ...tables('gd1a', 'seo_report_source_status'),
      ...tables('gd1b', 'seo_gsc_sitemap_snapshots', 'seo_gsc_url_inspections', 'seo_gsc_inspection_jobs'),
      ...tables('gd1b2', 'seo_gsc_sitemap_urls'),
      node('seo_index_coverage'),
      gsc('WF16 không lấy được dữ liệu mới; MH04 vẫn đọc dữ liệu đã lưu.'),
      workflow('WF16'),
    ],
  },
  {
    name: 'SEO_GA4_REPORT_ENABLED', phase: 'GĐ1', label: 'Báo cáo GA4 theo kênh',
    description: 'Lưu GA4 theo kênh và tổng property, hiện khối GA4 trên trang báo cáo.',
    screens: ['MH05'], workflows: ['Job đồng bộ GA4'],
    requirements: [
      ...tables('gd1c', 'seo_ga4_channel_daily', 'seo_ga4_property_daily'),
      { kind: 'ga4_token' }, { kind: 'ga4_client' }, { kind: 'ga4_sync' }, { kind: 'ga4_job' },
    ],
  },
  {
    name: 'SEO_PSI_DESKTOP_ENABLED', phase: 'GĐ1', label: 'PageSpeed desktop và CWV thực tế',
    description: 'WF02 đo thêm desktop và lưu Core Web Vitals thực tế theo thiết bị.',
    screens: ['MH03'], workflows: ['WF02'],
    requirements: [
      columns('gd1d', 'seo_aeo.seo_cwv_snapshots', 'device', 'field_lcp_ms', 'field_inp_ms', 'field_cls', 'field_available'),
      { kind: 'credential', provider: 'pagespeed', hint: 'WF02 không đo được PageSpeed.' },
      workflow('WF02'),
    ],
  },
  {
    name: 'SEO_CONTENT_AUDIT_DETAIL_ENABLED', phase: 'GĐ1', label: 'Audit nội dung chi tiết',
    description: 'Lưu chỉ số audit khi crawl, hiện tab audit nội dung và kế hoạch bài theo kỳ.',
    screens: ['MH06', 'MH07'], workflows: ['WF01'],
    requirements: [
      ...tables('gd1d', 'seo_agent_page_content_stats'),
      columns('gd1e', 'seo_agent_page_content_stats', 'h2_count', 'image_count', 'images_missing_alt', 'internal_links', 'external_links',
        'faq_count', 'title_length', 'meta_desc_length', 'word_count', 'schema_types', 'page_type', 'quality_score'),
      ...tables('gd1e', 'seo_content_period_plans'),
      columns('gd1e', 'seo_aeo.seo_content', 'published_url'),
      ...tables('gd1b', 'seo_gsc_url_inspections'),
      dep('SEO_GSC_INDEX_ENABLED', 'Trạng thái index của bài lấy từ kết quả kiểm index.'),
      workflow('WF01'),
    ],
  },
  {
    name: 'SEO_KEYWORD_MAPPING_ENABLED', phase: 'GĐ2', label: 'Mapping từ khoá và URL',
    description: 'Hiện nguồn volume/KD và tab gán từ khoá cho URL.',
    screens: ['MH08', 'MH09'], workflows: [],
    requirements: tables('gd2d', 'seo_keyword_url_map'),
  },
  {
    name: 'SEO_COMPETITOR_ENABLED', phase: 'GĐ2', label: 'Đối thủ và backlink',
    description: 'Hồ sơ đối thủ, backlink, khoảng trống từ khoá và lưu lượng ước tính hằng tháng.',
    screens: ['MH12', 'MH13'], workflows: ['WF17'],
    requirements: [
      ...tables('gd1a', 'seo_report_manual_inputs', 'seo_report_source_status'),
      ...tables('gd2a', 'seo_competitor_profiles'),
      budgetStatus,
      ...tables('gd2b', 'seo_backlink_snapshots'),
      ...tables('gd2c', 'seo_keyword_gap', 'seo_competitor_traffic_snapshots'),
      node('seo_competitor_links'),
      dataforseo('WF17 không lấy được dữ liệu mới.'),
      workflow('WF17'),
    ],
  },
  {
    name: 'SEO_TRENDS_ENABLED', phase: 'GĐ2', label: 'Xu hướng tìm kiếm',
    description: 'Lấy Google Trends qua DataForSEO hoặc CSV nhập tay và hiện tab Xu hướng.',
    screens: ['MH10'], workflows: ['WF20'],
    requirements: [
      ...tables('gd2e', 'seo_trends_snapshots'),
      ...tables('gd1a', 'seo_report_manual_inputs', 'seo_report_source_status'),
      budgetStatus,
      node('seo_trends'),
      dataforseo('WF20 không lấy được dữ liệu; vẫn nhập CSV được.'),
      dep('SEO_REPORT_MANUAL_INPUTS_ENABLED', 'Cần để nhập và duyệt CSV.'),
      workflow('WF20'),
    ],
  },
  {
    name: 'SEO_RANK_DEPTH_100_ENABLED', phase: 'GĐ2', label: 'Thứ hạng Top 100',
    description: 'WF15 kiểm thứ hạng tới độ sâu 100 cho tối đa 20 từ khoá.',
    screens: ['MH11'], workflows: ['WF15'],
    requirements: [
      columns('gd2e', 'seo_agent_rank_history', 'depth_used'),
      dataforseo('WF15 không kiểm được thứ hạng.'),
      workflow('WF15'),
    ],
  },
  {
    name: 'SEO_GSC_AI_ENABLED', phase: 'GĐ3', label: 'GSC AI tạo sinh',
    description: 'Lấy số liệu tìm kiếm AI tạo sinh từ Search Console.',
    screens: ['MH14'], workflows: ['WF21'],
    requirements: [
      ...tables('gd3a', 'seo_gsc_ai_daily'),
      node('seo_gsc_ai_pull'),
      gsc('WF21 không lấy được dữ liệu mới.'),
      workflow('WF21'),
    ],
  },
  {
    name: 'SEO_AI_OVERVIEW_ENABLED', phase: 'GĐ3', label: 'AI Overview',
    description: 'Kiểm AI Overview qua SERP DataForSEO và nhận ảnh chụp nhập tay.',
    screens: ['MH14'], workflows: ['WF18'],
    requirements: [
      ...tables('gd3b', 'seo_ai_overview_checks'),
      ...tables('gd1a', 'seo_report_manual_inputs'),
      node('seo_ai_overview_check'),
      dataforseo('WF18 không kiểm được SERP; vẫn nhập ảnh chụp được.'),
      workflow('WF18'),
    ],
  },
];

export const SEO_FLAGS: readonly SeoFlagDef[] = [
  ...SOURCES,
  {
    name: 'SEO_REPORT_FULL_ENABLED', phase: 'GĐ4', label: 'Báo cáo tháng đầy đủ',
    description: 'Chốt kỳ, đối soát, xem trước và duyệt báo cáo SEO tháng đầy đủ.',
    screens: ['MH01 (nút Xem trước)', 'MH02'], workflows: ['Cron tạo bản nháp'],
    requirements: [
      ...tables('gd4a', 'seo_report_periods'),
      ...tables('gd4b', 'seo_report_period_snapshots'),
      ...tables('gd4c', 'seo_report_reconciliation_results'),
      ...tables('gd4d', 'seo_content_acceptance_checks'),
      { kind: 'trigger', migration: 'gd4e', table: 'seo_report_period_snapshots', trigger: 'seo_report_snapshot_guard_trg' },
      node(...REPORT_NODE_TYPES),
      ...SOURCES.map((flag) => dep(flag.name, 'Phần tương ứng trong báo cáo sẽ hiện "Chưa có dữ liệu".')),
      { kind: 'draft_cron' },
    ],
  },
];

export const SEO_FLAG_NAMES = SEO_FLAGS.map((flag) => flag.name);

export function seoFlagDef(name: string): SeoFlagDef | undefined {
  return SEO_FLAGS.find((flag) => flag.name === name);
}

export function seoFlagDependsOn(flag: SeoFlagDef): string[] {
  return flag.requirements.flatMap((item) => (item.kind === 'flag' ? [item.flag] : []));
}

export function seoFlagDependents(name: string): string[] {
  return SEO_FLAGS.filter((flag) => seoFlagDependsOn(flag).includes(name)).map((flag) => flag.name);
}

/** Legacy SEO module flags. Shown read-only. */
export const LEGACY_SEO_FLAGS = [
  'PTT_SEO_GOVERNANCE_ENABLED', 'PTT_SEO_EXPERIMENTS_ENABLED', 'PTT_SEO_ENTERPRISE_ENABLED', 'PTT_SEO_BI_EXPORT_ENABLED',
  'PTT_SEO_CRON_ENABLED', 'PTT_SEO_AEO_ENABLED', 'SEO_SYNC_ENABLED', 'SEO_MODULE_ENABLED',
];
