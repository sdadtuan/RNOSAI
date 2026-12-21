import { buildPlanProposal } from './impl-plan-proposal.util';
import type { PlanProposalStaff } from './impl-plan-proposal.util';
import {
  assembleScheduleExportBundle,
  buildDailyScheduleBlocks,
  formatWorkingHoursRange,
  sliceWorkAcrossWorkingDays,
  type ScheduleExportRowMeta,
} from './impl-plan-schedule-export.util';
import { buildBusinessCalendar, ictDate, resetBusinessCalendars } from '../leads-funnel/business-hours.util';

function at(year: number, month: number, day: number, hour: number, minute: number): Date {
  return ictDate(year, month - 1, day, hour * 60 + minute);
}

function staff(id: number, open: number, ranh: Date): PlanProposalStaff {
  return {
    staff_id: id,
    name: `Staff ${id}`,
    open_task_count: open,
    workload_status: 'ranh',
    ranh_tu: ranh.toISOString(),
  };
}

describe('impl-plan-schedule-export.util', () => {
  afterEach(() => resetBusinessCalendars());

  it('labels working hours with ISO weekdays T2–T6 (not T1–T5)', () => {
    const cal = buildBusinessCalendar({ days: [1, 2, 3, 4, 5], start: '08:30', end: '18:30', holidays: [] });
    const label = formatWorkingHoursRange(cal);
    expect(label).toContain('T2–T6');
    expect(label).toContain('08:30–18:30');
    expect(label).not.toMatch(/T1/);
  });

  it('splits work across working days within business windows', () => {
    const cal = buildBusinessCalendar({ days: [1, 2, 3, 4, 5], start: '08:30', end: '18:30', holidays: [] });
    const start = at(2026, 11, 23, 17, 0);
    const end = at(2026, 11, 24, 11, 0);
    const slices = sliceWorkAcrossWorkingDays(start, end, 4, cal);
    expect(slices).toHaveLength(2);
    expect(slices[0]!.ymd).toBe('2026-11-23');
    expect(slices[1]!.ymd).toBe('2026-11-24');
    expect(slices[0]!.fromTime).toBe('17:00');
    expect(slices[0]!.toTime).toBe('18:30');
    expect(slices[1]!.fromTime).toBe('08:30');
    expect(slices[1]!.toTime).toBe('11:00');
    expect(slices[1]!.cumulativeTaskPct).toBe(100);
    const totalMin = slices.reduce((sum, s) => sum + Math.round(s.hours * 60), 0);
    expect(totalMin).toBe(240);
  });

  it('skips weekends when building daily blocks', () => {
    const cal = buildBusinessCalendar({ days: [1, 2, 3, 4, 5], start: '08:30', end: '18:30', holidays: [] });
    const floor = at(2026, 11, 20, 8, 30);
    const endFri = at(2026, 11, 20, 18, 30);
    const blocks = buildDailyScheduleBlocks(
      [
        {
          placementId: 'a',
          rowKey: 'a',
          itemCode: 'SEO-1',
          taskTitle: 'Task',
          serviceLabel: 'SEO',
          assigneeName: 'A',
          assigneeSuggested: false,
          plannedHours: 10,
          start: floor,
          due: endFri,
        },
      ],
      floor,
      endFri,
      10,
      cal,
    );
    expect(blocks.every((block) => block.ymd !== '2026-11-21' && block.ymd !== '2026-11-22')).toBe(true);
    expect(blocks[blocks.length - 1]!.ymd).toBe('2026-11-20');
    expect(blocks[blocks.length - 1]!.cumulativeProjectPct).toBe(100);
  });

  it('waits for dependencies and ends on the last scheduled day', () => {
    const cal = buildBusinessCalendar({ days: [1, 2, 3, 4, 5], start: '08:30', end: '18:30', holidays: [] });
    const floor = at(2026, 11, 23, 8, 30);
    const candidates = new Map<string, PlanProposalStaff[]>([['SEO', [staff(7, 0, floor)]]]);
    const proposal = buildPlanProposal({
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
    const rowMeta = new Map<string, ScheduleExportRowMeta>([
      [
        'a',
        {
          key: 'a',
          item_code: 'A',
          title: 'A',
          group_code: 'SEO',
          group_name: 'SEO',
          planned_hours: 10,
          assignee_staff_id: 7,
          predecessor_codes: [],
        },
      ],
      [
        'b',
        {
          key: 'b',
          item_code: 'B',
          title: 'B',
          group_code: 'SEO',
          group_name: 'SEO',
          planned_hours: 10,
          assignee_staff_id: 7,
          predecessor_codes: ['A'],
        },
      ],
    ]);
    const bundle = assembleScheduleExportBundle({
      proposalInput: {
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
      },
      rowMetaByKey: rowMeta,
      nameByStaffId: new Map([[7, 'Staff 7']]),
      summary: proposal.summary,
    });
    expect(proposal.summary.planned_end_at).toBe(at(2026, 11, 24, 18, 30).toISOString());
  });
});