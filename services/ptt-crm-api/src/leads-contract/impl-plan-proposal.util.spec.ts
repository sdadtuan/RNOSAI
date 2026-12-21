import { businessCalendar, ictDate } from '../leads-funnel/business-hours.util';
import {
  buildPlanProposal,
  planHasUnassigned,
  planRowPeopleCount,
  rankProposalStaff,
  splitHoursAcrossSlots,
  type PlanProposalStaff,
} from './impl-plan-proposal.util';

function at(year: number, month: number, day: number, hour: number, minute: number): Date {
  return ictDate(year, month - 1, day, hour * 60 + minute);
}

describe('planRowPeopleCount', () => {
  it('defaults to 1 and respects small integer qty', () => {
    expect(planRowPeopleCount(0)).toBe(1);
    expect(planRowPeopleCount(2)).toBe(2);
    expect(planRowPeopleCount(12)).toBe(1);
    expect(planRowPeopleCount(1, 3)).toBe(3);
  });
});

describe('splitHoursAcrossSlots', () => {
  it('splits evenly', () => {
    expect(splitHoursAcrossSlots(10, 2)).toEqual([5, 5]);
    expect(splitHoursAcrossSlots(10, 3).reduce((a, b) => a + b, 0)).toBe(10);
  });
});

describe('rankProposalStaff', () => {
  it('orders by open tasks, then ranh_tu, then name', () => {
    const list: PlanProposalStaff[] = [
      { staff_id: 1, name: 'B', open_task_count: 2, workload_status: 'vua', ranh_tu: '2026-11-24T10:00:00.000Z' },
      { staff_id: 2, name: 'A', open_task_count: 1, workload_status: 'ranh', ranh_tu: '2026-11-25T08:30:00.000Z' },
      { staff_id: 3, name: 'C', open_task_count: 1, workload_status: 'ranh', ranh_tu: '2026-11-24T08:30:00.000Z' },
    ];
    const ranked = rankProposalStaff(list);
    expect(ranked.map((s) => s.staff_id)).toEqual([3, 2, 1]);
  });
});

describe('buildPlanProposal schedule', () => {
  const cal = businessCalendar('marketing');
  const floor = at(2026, 11, 23, 8, 30);

  function staff(id: number, tasks: number, ranh: Date): PlanProposalStaff {
    return {
      staff_id: id,
      name: `S${id}`,
      open_task_count: tasks,
      workload_status: 'ranh',
      ranh_tu: ranh.toISOString(),
    };
  }

  it('two dependent 10h rows for same person end Tue 18:30 from Mon 08:30', () => {
    const candidates = new Map<string, PlanProposalStaff[]>([['SEO', [staff(7, 0, floor)]]]);
    const { rows, summary } = buildPlanProposal({
      rows: [
        {
          key: 'a',
          sort_order: 0,
          title: 'A',
          role_id: 'SEO',
          qty: 1,
          planned_hours: 10,
          assignee_staff_id: 7,
          predecessor_keys: [],
        },
        {
          key: 'b',
          sort_order: 1,
          title: 'B',
          role_id: 'SEO',
          qty: 1,
          planned_hours: 10,
          assignee_staff_id: 7,
          predecessor_keys: ['a'],
        },
      ],
      candidatesByRole: candidates,
      baseRanhByStaff: new Map([[7, floor]]),
      existingByAssignee: new Map(),
      roleLabels: new Map([['SEO', 'SEO']]),
      floor,
      cal,
    });
    expect(rows[1].scheduled_due_at).toBe(at(2026, 11, 24, 18, 30).toISOString());
    expect(summary.planned_end_at).toBe(at(2026, 11, 24, 18, 30).toISOString());
  });

  it('respects locked due and flags capacity warning', () => {
    const candidates = new Map<string, PlanProposalStaff[]>([['SEO', [staff(7, 0, floor)]]]);
    const early = at(2026, 11, 23, 10, 0);
    const { rows } = buildPlanProposal({
      rows: [
        {
          key: 'a',
          sort_order: 0,
          title: 'A',
          role_id: 'SEO',
          qty: 1,
          planned_hours: 10,
          assignee_staff_id: 7,
          due_locked: true,
          deadline_at: early.toISOString(),
        },
      ],
      candidatesByRole: candidates,
      baseRanhByStaff: new Map([[7, floor]]),
      existingByAssignee: new Map(),
      roleLabels: new Map([['SEO', 'SEO']]),
      floor,
      cal,
    });
    expect(rows[0].scheduled_due_at).toBe(early.toISOString());
    expect(rows[0].capacity_warning).toBe(true);
  });
});

describe('planHasUnassigned', () => {
  it('detects missing assignees', () => {
    expect(planHasUnassigned([{ assignee_staff_id: 1 }, { assignee_staff_id: null }])).toBe(true);
    expect(planHasUnassigned([{ assignee_staff_id: 1 }])).toBe(false);
  });
});

describe('buildPlanProposal people summary', () => {
  const cal = businessCalendar('marketing');
  const floor = at(2026, 11, 23, 8, 30);

  function staff(id: number, tasks: number, ranh: Date): PlanProposalStaff {
    return {
      staff_id: id,
      name: `S${id}`,
      open_task_count: tasks,
      workload_status: 'ranh',
      ranh_tu: ranh.toISOString(),
    };
  }

  it('counts distinct staff per role, not slot rows', () => {
    const auto = staff(115, 0, floor);
    const aie = staff(114, 0, floor);
    const candidates = new Map<string, PlanProposalStaff[]>([
      ['AUTO', [auto]],
      ['AIE', [aie]],
    ]);
    const { summary } = buildPlanProposal({
      rows: [
        { key: 'a1', sort_order: 0, title: 'A1', role_id: 'AUTO', qty: 1, planned_hours: 4, assignee_staff_id: null, predecessor_keys: [] },
        { key: 'a2', sort_order: 1, title: 'A2', role_id: 'AUTO', qty: 1, planned_hours: 4, assignee_staff_id: null, predecessor_keys: [] },
        { key: 'a3', sort_order: 2, title: 'A3', role_id: 'AUTO', qty: 1, planned_hours: 4, assignee_staff_id: null, predecessor_keys: [] },
        { key: 'e1', sort_order: 3, title: 'E1', role_id: 'AIE', qty: 1, planned_hours: 6, assignee_staff_id: null, predecessor_keys: [] },
        { key: 'e2', sort_order: 4, title: 'E2', role_id: 'AIE', qty: 1, planned_hours: 6, assignee_staff_id: null, predecessor_keys: [] },
      ],
      candidatesByRole: candidates,
      baseRanhByStaff: new Map([
        [114, floor],
        [115, floor],
      ]),
      existingByAssignee: new Map(),
      roleLabels: new Map([
        ['AUTO', 'Marketing Automation Specialist'],
        ['AIE', 'AI Engineer'],
      ]),
      floor,
      cal,
    });
    const autoRow = summary.people_by_role.find((r) => r.role_id === 'AUTO');
    const aieRow = summary.people_by_role.find((r) => r.role_id === 'AIE');
    expect(autoRow?.count).toBe(1);
    expect(aieRow?.count).toBe(1);
    expect(summary.people_total).toBe(2);
  });

  it('tracks empty slots as chưa có người per role', () => {
    const candidates = new Map<string, PlanProposalStaff[]>([['SEO', []]]);
    const { summary } = buildPlanProposal({
      rows: [
        { key: 'x', sort_order: 0, title: 'X', role_id: 'SEO', qty: 2, planned_hours: 8, assignee_staff_id: null, predecessor_keys: [] },
      ],
      candidatesByRole: candidates,
      baseRanhByStaff: new Map(),
      existingByAssignee: new Map(),
      roleLabels: new Map([['SEO', 'SEO']]),
      floor,
      cal,
    });
    const seo = summary.people_by_role.find((r) => r.role_id === 'SEO');
    expect(seo?.count).toBe(0);
    expect(seo?.unassigned_count).toBe(2);
    expect(summary.people_total).toBe(2);
  });
});