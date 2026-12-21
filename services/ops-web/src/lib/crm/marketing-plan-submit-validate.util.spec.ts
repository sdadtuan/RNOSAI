import { describe, expect, it } from 'vitest';
import type { MarketingPlanSectionState } from '@/lib/api';
import { validateMarketingPlanSectionsForSubmit } from './marketing-plan-submit-validate.util';

function emptySection(): MarketingPlanSectionState {
  return {
    owner_staff_id: null,
    owner_name: '',
    status: 'empty',
    deadline: '',
    notes: '',
    attachments: [],
    content: {},
  };
}

function allDoneSections(): Record<string, MarketingPlanSectionState> {
  const keys = [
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
  ];
  const out: Record<string, MarketingPlanSectionState> = {};
  for (const key of keys) {
    out[key] = { ...emptySection(), status: 'done' };
  }
  return out;
}

describe('validateMarketingPlanSectionsForSubmit', () => {
  it('lists required brief fields on empty plan without status-done checks', () => {
    const sections = allDoneSections();
    sections.brief = { ...emptySection(), status: 'draft' };
    const missing = validateMarketingPlanSectionsForSubmit(sections);
    expect(missing.some((m) => m.field === 'status')).toBe(false);
    expect(missing.some((m) => m.field === 'goals')).toBe(true);
    expect(missing.some((m) => m.field === 'scope')).toBe(true);
  });

  it('drops brief goals/scope when filled in merged draft', () => {
    const sections = allDoneSections();
    sections.brief = {
      ...emptySection(),
      status: 'done',
      content: { goals: 'CEO3-TEST-GOALS', scope: 'CEO3-TEST-SCOPE' },
    };
    const missing = validateMarketingPlanSectionsForSubmit(sections);
    expect(missing.filter((m) => m.section === 'brief' && (m.field === 'goals' || m.field === 'scope'))).toEqual([]);
  });
});