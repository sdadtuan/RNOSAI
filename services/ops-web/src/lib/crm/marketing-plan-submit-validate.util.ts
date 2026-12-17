import type { MarketingPlanSectionState } from '@/lib/api';
import type { MarketingPlanMissingItem } from './marketing-plan-missing.util';

/** Section keys and meta — kept in sync with ptt-crm-api marketing-plan-sections.util.ts */
const MP_SECTION_KEYS = [
  'brief',
  'research',
  'strategy',
  'content',
  'media',
  'crm_conversion',
  'work_plan',
  'budget',
  'kpi',
  'review',
] as const;

type MpSectionKey = (typeof MP_SECTION_KEYS)[number];

const MP_SECTION_META: Record<MpSectionKey, { title: string }> = {
  brief: { title: 'Tổng quan dự án' },
  research: { title: 'Nghiên cứu và đánh giá hiện trạng' },
  strategy: { title: 'Chiến lược và lộ trình' },
  content: { title: 'Nội dung và sản xuất' },
  media: { title: 'Kế hoạch quảng cáo' },
  crm_conversion: { title: 'CRM và chuyển đổi' },
  work_plan: { title: 'Kế hoạch công việc' },
  budget: { title: 'Ngân sách và nguồn lực' },
  kpi: { title: 'KPI và đo lường' },
  review: { title: 'Rà soát và phê duyệt' },
};

function textOf(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function filled(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => filled(item));
  }
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) => filled(v));
  }
  return textOf(value).trim().length > 0;
}

function sectionOf(
  sections: Record<string, MarketingPlanSectionState>,
  key: MpSectionKey,
): MarketingPlanSectionState {
  return (
    sections[key] ?? {
      owner_staff_id: null,
      owner_name: '',
      status: 'empty',
      deadline: '',
      notes: '',
      attachments: [],
      content: {},
    }
  );
}

/** Client-side mirror of validateSectionsForSubmit (API marketing-plan-sections.util.ts). */
export function validateMarketingPlanSectionsForSubmit(
  sections: Record<string, MarketingPlanSectionState>,
): MarketingPlanMissingItem[] {
  const missing: MarketingPlanMissingItem[] = [];
  const need = (section: MpSectionKey, field: string, label: string, value: unknown) => {
    if (!filled(value)) missing.push({ section, field, label });
  };

  const brief = sectionOf(sections, 'brief').content;
  need('brief', 'goals', 'Mục tiêu marketing', brief.goals);
  need('brief', 'scope', 'Phạm vi', brief.scope);

  const research = sectionOf(sections, 'research').content;
  need('research', 'market', 'Nghiên cứu thị trường', research.market);
  need('research', 'insights', 'Insight / kết luận', research.insights || research.conclusion);

  const strategy = sectionOf(sections, 'strategy').content;
  need('strategy', 'direction', 'Định hướng chiến lược', strategy.direction);
  need('strategy', 'phases', 'Lộ trình các giai đoạn', strategy.phases);

  const content = sectionOf(sections, 'content').content;
  need('content', 'pillars', 'Content pillar', content.pillars);
  need('content', 'topics', 'Danh mục topic', content.topics);

  const media = sectionOf(sections, 'media').content;
  need('media', 'monthly_budgets', 'Ngân sách theo tháng / kênh', media.monthly_budgets || media.channels);

  const crm = sectionOf(sections, 'crm_conversion').content;
  need('crm_conversion', 'funnel', 'Phễu chuyển đổi', crm.funnel);
  need('crm_conversion', 'sla', 'SLA xử lý Lead', crm.sla);

  const items = asArray(sectionOf(sections, 'work_plan').content.items);
  if (items.length === 0) {
    missing.push({ section: 'work_plan', field: 'items', label: 'Kế hoạch công việc: ít nhất một đầu việc' });
  }

  const budget = sectionOf(sections, 'budget').content;
  need(
    'budget',
    'explanation',
    'Giải trình ngân sách / nguồn lực',
    budget.explanation || budget.ads_inherited || budget.adjusted_hours,
  );

  const kpis = asArray(sectionOf(sections, 'kpi').content.kpis);
  if (kpis.length === 0) {
    missing.push({ section: 'kpi', field: 'kpis', label: 'KPI: ít nhất một chỉ tiêu' });
  }

  const review = sectionOf(sections, 'review').content;
  need('review', 'submission_notes', 'Nội dung trình duyệt', review.submission_notes);

  return missing;
}

export function marketingPlanSectionContentComplete(
  sections: Record<string, MarketingPlanSectionState>,
  sectionKey: string,
): boolean {
  return !validateMarketingPlanSectionsForSubmit(sections).some((m) => m.section === sectionKey);
}

export function marketingPlanSectionsDiffer(
  a: MarketingPlanSectionState | undefined,
  b: MarketingPlanSectionState | undefined,
): boolean {
  if (!a || !b) return true;
  return JSON.stringify(a) !== JSON.stringify(b);
}

export function mergeMarketingPlanSectionDrafts(
  server: Record<string, MarketingPlanSectionState>,
  localDrafts: Partial<Record<string, MarketingPlanSectionState>>,
): Record<string, MarketingPlanSectionState> {
  const merged = { ...server };
  for (const [key, draft] of Object.entries(localDrafts)) {
    if (draft) merged[key] = draft;
  }
  return merged;
}