import { describe, expect, it } from 'vitest';
import {
  dedupeMarketingPlanMissing,
  groupMarketingPlanMissingBySection,
  marketingPlanContentSubForField,
  marketingPlanSubmitTooltip,
  showMarketingPlanMissingNotice,
  showMarketingPlanSubmitActions,
  type MarketingPlanStepGroupMeta,
  type MarketingPlanTabMeta,
} from './marketing-plan-missing.util';
import {
  MARKETING_PLAN_SECTION_META,
  MARKETING_PLAN_STEPS,
  MARKETING_PLAN_STORAGE_KEYS,
} from './marketing-plan-steps.util';

const SECTION_TABS: MarketingPlanTabMeta[] = MARKETING_PLAN_STORAGE_KEYS.map((key) => ({
  key,
  ...MARKETING_PLAN_SECTION_META[key],
}));

const STEPS_FOR_GROUP: MarketingPlanStepGroupMeta[] = MARKETING_PLAN_STEPS.map((s) => ({
  key: s.key,
  no: s.no,
  en: s.en,
  vi: s.vi,
  sections: s.sections,
}));

describe('marketing-plan-missing.util', () => {
  it('dedupes by label', () => {
    const items = [
      { section: 'brief', field: 'goals', label: 'Mục tiêu marketing' },
      { section: 'brief', field: 'goals', label: 'Mục tiêu marketing' },
      { section: 'brief', field: 'scope', label: 'Phạm vi' },
    ];
    expect(dedupeMarketingPlanMissing(items)).toHaveLength(2);
  });

  it('shows notice only for editable workflow with missing items', () => {
    expect(showMarketingPlanMissingNotice('draft', false, 2)).toBe(true);
    expect(showMarketingPlanMissingNotice('pending_ceo', false, 2)).toBe(false);
    expect(showMarketingPlanMissingNotice('draft', true, 2)).toBe(false);
    expect(showMarketingPlanMissingNotice('approved', false, 1)).toBe(false);
  });

  it('maps content sub-tabs', () => {
    expect(marketingPlanContentSubForField('pillars')).toBe('topic');
    expect(marketingPlanContentSubForField('topics')).toBe('topic');
    expect(marketingPlanContentSubForField('market')).toBeNull();
  });

  it('builds submit tooltip', () => {
    const missing = [{ section: 'brief', field: 'goals', label: 'Mục tiêu marketing' }];
    expect(marketingPlanSubmitTooltip(true, false, missing)).toBeUndefined();
    expect(marketingPlanSubmitTooltip(false, true, missing)).toBe('Đang xử lý…');
    expect(marketingPlanSubmitTooltip(false, false, missing)).toBeTruthy();
    expect(marketingPlanSubmitTooltip(false, false, missing)).toContain('Mục tiêu marketing');
  });

  it('submit actions hidden when locked or submitted', () => {
    expect(showMarketingPlanSubmitActions(true, false, 'draft')).toBe(true);
    expect(showMarketingPlanSubmitActions(true, true, 'draft')).toBe(false);
    expect(showMarketingPlanSubmitActions(true, false, 'pending_ceo')).toBe(false);
  });

  it('groups missing by 6 steps with Vietnamese titles', () => {
    const missing = [
      { section: 'brief', field: 'goals', label: 'Mục tiêu marketing' },
      { section: 'brief', field: 'scope', label: 'Phạm vi' },
      { section: 'brief', field: 'status', label: 'Tổng quan dự án: đánh dấu Đã xong' },
      { section: 'work_plan', field: 'items', label: 'Kế hoạch công việc: ít nhất một đầu việc' },
    ];
    const grouped = groupMarketingPlanMissingBySection(missing, STEPS_FOR_GROUP, SECTION_TABS);
    expect(grouped).toHaveLength(2);
    expect(grouped[0].line).toBe('01 Tổng quan & Mục tiêu: Mục tiêu marketing, Phạm vi');
    expect(grouped[0].firstItem.field).toBe('goals');
    expect(grouped[0].section).toBe('overview');
    expect(grouped[1].line).toContain('Kế hoạch công việc');
    expect(grouped[1].section).toBe('work_plan');
    expect(grouped[1].line).not.toMatch(/Đã xong/i);
  });

  it('drops legacy status-missing items from grouped lines', () => {
    const missing = [
      { section: 'brief', field: 'status', label: 'Tổng quan dự án: đánh dấu Đã xong' },
      { section: 'brief', field: 'goals', label: 'Mục tiêu marketing' },
      { section: 'research', field: 'market', label: 'Nghiên cứu thị trường' },
    ];
    const grouped = groupMarketingPlanMissingBySection(missing, STEPS_FOR_GROUP, SECTION_TABS);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].line).toBe('01 Tổng quan & Mục tiêu: Mục tiêu marketing, Nghiên cứu thị trường');
    expect(grouped[0].line).not.toMatch(/Đã xong/i);
  });

  it('preserves step order and skips empty steps', () => {
    const missing = [
      { section: 'research', field: 'market', label: 'Nghiên cứu thị trường' },
      { section: 'brief', field: 'goals', label: 'Mục tiêu marketing' },
      { section: 'kpi', field: 'kpis', label: 'KPI: ít nhất một chỉ tiêu' },
    ];
    const grouped = groupMarketingPlanMissingBySection(missing, STEPS_FOR_GROUP, SECTION_TABS);
    expect(grouped.map((g) => g.section)).toEqual(['overview', 'budget_kpi']);
  });
});