import { describe, expect, it } from 'vitest';
import { joinMarketingPlanGoals, joinMarketingPlanScope } from './marketing-plan-brief-fields.util';

describe('marketing-plan-brief-fields.util', () => {
  it('joinGoals does not re-append prior goals aggregate', () => {
    const first = joinMarketingPlanGoals({ goals_overall: 'Tăng lead', goals_gd1: 'GD1 text' });
    const second = joinMarketingPlanGoals({
      goals_overall: 'Tăng lead',
      goals_gd1: 'GD1 text',
      goals: first,
    });
    expect(second).toBe(first);
    expect(second.split('\n')).toHaveLength(2);
  });

  it('joinScope does not re-append prior scope aggregate', () => {
    const first = joinMarketingPlanScope({ scope_contract: 'Hợp đồng 6 tháng', scope_detail: 'Meta + content' });
    const second = joinMarketingPlanScope({
      scope_contract: 'Hợp đồng 6 tháng',
      scope_detail: 'Meta + content',
      scope: first,
    });
    expect(second).toBe(first);
    expect(second.split('\n')).toHaveLength(2);
  });
});