import { emptySections, validateSectionsForSubmit } from '../marketing-plans/marketing-plan-sections.util';
import { patchSection } from '../marketing-plans/marketing-plan-workspace.pg';
import {
  buildOfficialMpSectionPatches,
  contractApprovalWaitState,
  fillImplPlanRows,
  implPlanWaitState,
  marketingPlanWaitState,
} from './ai-delivery-chain.util';

describe('ai-delivery-chain.util', () => {
  it('detects contract approval wait states', () => {
    expect(contractApprovalWaitState({ status: 'active' }, null)).toBe('approved');
    expect(contractApprovalWaitState({ status: 'draft' }, { status: 'approved' })).toBe('approved');
    expect(contractApprovalWaitState({ status: 'draft' }, { status: 'pending' })).toBe('waiting_gdkd');
    expect(contractApprovalWaitState({ status: 'draft' }, { status: 'rejected' })).toBe('rejected');
    expect(contractApprovalWaitState({ status: 'draft' }, null)).toBe('not_submitted');
  });

  it('detects marketing plan wait states', () => {
    expect(marketingPlanWaitState('approved')).toBe('approved');
    expect(marketingPlanWaitState('pending_ceo')).toBe('waiting_ceo');
    expect(marketingPlanWaitState('returned')).toBe('returned');
    expect(marketingPlanWaitState('draft')).toBe('editable');
  });

  it('detects impl plan wait states', () => {
    expect(implPlanWaitState({ effective: { id: 2, status: 'approved' }, versions: [{ id: 2, status: 'approved' }] })).toBe('approved');
    expect(implPlanWaitState({ submitted: { id: 2, status: 'submitted' } })).toBe('waiting_ceo');
    expect(implPlanWaitState({ editable: { id: 3, status: 'draft' } })).toBe('editable');
    expect(implPlanWaitState({ returned: { id: 2, status: 'returned' }, versions: [{ id: 2, status: 'returned' }] })).toBe('returned');
    expect(implPlanWaitState({})).toBe('none');
  });

  it('builds official MP patches that satisfy validateSectionsForSubmit and preserve existing fields', () => {
    let sections = emptySections();
    sections = patchSection(sections, 'brief', { content: { goals: 'Mục tiêu người đã nhập' } });
    const patches = buildOfficialMpSectionPatches({
      aiOutput: { direction: 'Chiến lược tăng trưởng Q1' },
      brief: { goals: 'Mục tiêu AI' },
      solution: { summary: 'Tóm tắt giải pháp' },
      quote: { total_vnd: 25000000, lines: [{ item_code: 'SEO-001', name: 'Audit SEO', qty: 1 }] },
      existingSections: sections,
    });
    for (const [k, p] of Object.entries(patches)) {
      if (p) sections = patchSection(sections, k as keyof typeof sections, p);
    }
    expect(sections.brief.content.goals).toBe('Mục tiêu người đã nhập');
    expect(sections.strategy.content.direction).toBe('Chiến lược tăng trưởng Q1');
    expect(validateSectionsForSubmit(sections)).toEqual([]);
  });

  it('fills impl plan rows preferring AI staff per role and falling back to proposal slots', () => {
    const res = fillImplPlanRows({
      rows: [
        { id: 1, title: 'Viết bài chuẩn SEO', role_id: 'CC', planned_hours: 0, acceptance_criteria: '' },
        { id: 2, title: 'Thiết kế banner', role_id: 'GD', planned_hours: 4, acceptance_criteria: 'Đúng kích thước' },
        { id: 3, title: 'Tối ưu kỹ thuật', role_id: 'WEB', planned_hours: 3, acceptance_criteria: '' },
      ],
      aiStaffByRole: new Map([['CC', 201]]),
      proposalRows: [{ row_id: 2, suggested_slots: [{ staff_id: 55 }] }],
    });
    expect(res.rows[0].assignee_staff_id).toBe(201);
    expect(res.rows[0].planned_hours).toBe(2);
    expect(res.rows[0].acceptance_criteria).toContain('Viết bài chuẩn SEO');
    expect(res.rows[1].assignee_staff_id).toBe(55);
    expect(res.rows[2].assignee_staff_id).toBeNull();
    expect(res.unassigned).toHaveLength(1);
  });
});
