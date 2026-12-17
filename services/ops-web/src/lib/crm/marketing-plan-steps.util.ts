import { marketingPlanSectionContentComplete } from './marketing-plan-submit-validate.util';
import type { MarketingPlanSectionState } from '@/lib/api';

export const MARKETING_PLAN_STORAGE_KEYS = [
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

export type MarketingPlanStorageKey = (typeof MARKETING_PLAN_STORAGE_KEYS)[number];

export const MARKETING_PLAN_SECTION_META: Record<
  MarketingPlanStorageKey,
  { no: string; en: string; vi: string }
> = {
  brief: { no: '01', en: 'Project Brief', vi: 'Tổng quan dự án' },
  research: { no: '02', en: 'Research & Audit', vi: 'Nghiên cứu và đánh giá hiện trạng' },
  strategy: { no: '03', en: 'Strategy & Roadmap', vi: 'Chiến lược và lộ trình' },
  content: { no: '04', en: 'Content & Production', vi: 'Nội dung và sản xuất' },
  media: { no: '05', en: 'Media Planning', vi: 'Kế hoạch quảng cáo' },
  crm_conversion: { no: '06', en: 'CRM & Conversion', vi: 'CRM và chuyển đổi' },
  work_plan: { no: '07', en: 'Work Plan', vi: 'Kế hoạch công việc' },
  budget: { no: '08', en: 'Budget & Resources', vi: 'Ngân sách và nguồn lực' },
  kpi: { no: '09', en: 'KPI & Measurement', vi: 'KPI và đo lường' },
  review: { no: '10', en: 'Review & Approval', vi: 'Rà soát và phê duyệt' },
};

export const MARKETING_PLAN_STEPS = [
  {
    key: 'overview',
    no: '01',
    en: 'Overview & Goals',
    vi: 'Tổng quan & Mục tiêu',
    sections: ['brief', 'research'] as const satisfies readonly MarketingPlanStorageKey[],
  },
  {
    key: 'strategy',
    no: '02',
    en: 'Strategy',
    vi: 'Chiến lược',
    sections: ['strategy'] as const,
  },
  {
    key: 'content_channels',
    no: '03',
    en: 'Content & Channels',
    vi: 'Nội dung & Kênh',
    sections: ['content', 'media', 'crm_conversion'] as const,
  },
  {
    key: 'work_plan',
    no: '04',
    en: 'Work Plan',
    vi: 'Kế hoạch công việc',
    sections: ['work_plan'] as const,
  },
  {
    key: 'budget_kpi',
    no: '05',
    en: 'Budget & KPI',
    vi: 'Ngân sách & KPI',
    sections: ['budget', 'kpi'] as const,
  },
  {
    key: 'review',
    no: '06',
    en: 'Review & CEO Submit',
    vi: 'Rà soát & Gửi CEO',
    sections: ['review'] as const,
  },
] as const;

export type MarketingPlanStepKey = (typeof MARKETING_PLAN_STEPS)[number]['key'];

const SECTION_TO_STEP = new Map<string, MarketingPlanStepKey>(
  MARKETING_PLAN_STEPS.flatMap((step) => step.sections.map((s) => [s, step.key] as const)),
);

export function marketingPlanStepForSection(section: string): MarketingPlanStepKey {
  return SECTION_TO_STEP.get(section) ?? 'overview';
}

export function marketingPlanStepContentComplete(
  sections: Record<string, MarketingPlanSectionState>,
  stepKey: MarketingPlanStepKey,
): boolean {
  const step = MARKETING_PLAN_STEPS.find((s) => s.key === stepKey);
  if (!step) return false;
  return step.sections.every((key) => marketingPlanSectionContentComplete(sections, key));
}