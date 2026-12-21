import {
  emptySections,
  evaluateImplGate,
  MP_WORKFLOW_LABELS,
  parseSectionsJson,
  seedSectionsFromPlan,
  sectionsDoneCount,
  sectionsLocked,
  validateSectionsForSubmit,
} from './marketing-plan-sections.util';

describe('marketing-plan-sections.util', () => {
  it('parses empty json into 10 sections', () => {
    const sections = parseSectionsJson('{}');
    expect(Object.keys(sections)).toHaveLength(10);
    expect(sectionsDoneCount(sections)).toBe(0);
    expect(validateSectionsForSubmit(sections).length).toBeGreaterThan(0);
  });

  it('accepts submit when required content is filled', () => {
    const sections = emptySections();
    sections.brief.content.goals = 'Tăng lead thẩm mỹ';
    sections.brief.content.scope = '6 tháng Meta + content';
    sections.research.content.market = 'TP.HCM';
    sections.research.content.insights = 'Khách lo cơ sở kém';
    sections.strategy.content.direction = 'Brand + performance';
    sections.strategy.content.phases = [{ key: 'T1', milestones: 'Setup', conditions: '', budget_estimate: '15' }];
    sections.content.content.pillars = 'Thương hiệu';
    sections.content.content.topics = [{ name: 'Hành trình thương hiệu' }];
    sections.media.content.monthly_budgets = 'T1: 15tr';
    sections.crm_conversion.content.funnel = '100% → 50%';
    sections.crm_conversion.content.sla = '15 phút';
    sections.work_plan.content.items = [{ item_code: 'DES-01', title: 'Thiết kế' }];
    sections.budget.content.explanation = 'Giờ công nội bộ tách ads';
    sections.kpi.content.kpis = [{ name: 'CPL', target: '92000' }];
    sections.review.content.submission_notes = 'Trình CEO duyệt';
    expect(validateSectionsForSubmit(sections)).toEqual([]);
  });

  it('seeds from growth sections and preliminary fields without overwriting filled values', () => {
    const seeded = seedSectionsFromPlan({
      north_star: 'CPL 92k',
      objectives: 'Ra mắt thương hiệu',
      notes: 'Từ AM',
      strategy_framework_json: JSON.stringify({ strategy: 'Awareness rồi chuyển đổi' }),
      target_market_prof_json: JSON.stringify({
        market_context: 'Thẩm mỹ HCM',
        insights_evidence: 'Khách tin bác sĩ',
      }),
      growth_sections: {
        content_pillars: [{ name: 'Chuyên môn' }],
        kpi_tree: [{ name: 'CPL', target: '92000', unit: 'đ' }],
      },
    });
    expect(String(seeded.brief.content.goals)).toContain('CPL');
    expect(String(seeded.research.content.market)).toContain('Thẩm mỹ');
    expect(String(seeded.content.content.pillars)).toContain('Chuyên môn');
    expect((seeded.kpi.content.kpis as Array<{ name: string }>)[0].name).toBe('CPL');

    seeded.brief.content.goals = 'Đã sửa tay';
    const again = seedSectionsFromPlan({
      ...{
        north_star: 'KHÔNG GHI ĐÈ',
        mp_sections_json: seeded,
      },
    });
    expect(again.brief.content.goals).toBe('Đã sửa tay');
  });

  it('locks sections while pending CEO or approved', () => {
    expect(sectionsLocked('pending_ceo')).toBe(true);
    expect(sectionsLocked('approved')).toBe(true);
    expect(sectionsLocked('returned')).toBe(false);
    expect(sectionsLocked('draft')).toBe(false);
  });

  it('evaluates impl gate only when flag is on and not yet approved', () => {
    expect(evaluateImplGate({ plan_id: 1, mp_gate_required: false, mp_workflow_status: 'draft' }).blocking).toBe(
      false,
    );
    expect(evaluateImplGate({ plan_id: 2, mp_gate_required: true, mp_workflow_status: 'approved' }).blocking).toBe(
      false,
    );
    const blocked = evaluateImplGate({ plan_id: 3, mp_gate_required: true, mp_workflow_status: 'in_progress' });
    expect(blocked.blocking).toBe(true);
    expect(blocked.workflow_label).toBe(MP_WORKFLOW_LABELS.in_progress);
    expect(blocked.message).toMatch(/Marketing Plan chưa được CEO duyệt/);
    expect(evaluateImplGate({ mp_gate_required: true, mp_workflow_status: 'draft' }).blocking).toBe(false);
  });
});
