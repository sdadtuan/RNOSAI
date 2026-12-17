import {
  acceptOverdue,
  addBusinessMinutesForTests,
  endOfDeadlineDaySaigon,
  implTaskSourceKey,
  isOnTimeVsDeadline,
  mayAcceptTask,
  mayReviewTask,
  maySubmitDeliverable,
  hoursLogStaffId,
  requireWorkedHours,
  resolveActivationDueIso,
  slaActivationIndicator,
  taskActivationDueAt,
  taskReviewDueAt,
} from './impl-task.util';
import { businessCalendar } from '../leads-funnel/business-hours.util';
import { assigneeChanged, newRowsForInsert, planRowToSourceKey, removedSourceKeys, taskNeedsFieldUpdate, type TaskSyncExisting } from './impl-task-sync.util';
import type { ImplPlanRowRow } from './impl-plan-pg.repository';
import { freeHoursRemaining } from './impl-plan-cost.util';

const cal = businessCalendar('marketing');

describe('impl task SLAs', () => {
  it('accept due uses 15 working minutes', () => {
    const fri = new Date('2026-11-20T02:00:00.000Z'); // 09:00 Saigon Fri
    const due = addBusinessMinutesForTests(fri, 15, cal);
    expect(due.getTime()).toBeGreaterThan(fri.getTime());
    expect(due.getTime() - fri.getTime()).toBeLessThanOrEqual(16 * 60 * 1000);
  });

  it('activation SLA +1 working hour after CEO approve', () => {
    const from = new Date('2026-11-20T02:00:00.000Z');
    const due = taskActivationDueAt(from, cal);
    expect(due.getTime()).toBeGreaterThan(from.getTime());
  });

  it('review SLA +2 working hours', () => {
    const from = new Date('2026-11-20T02:00:00.000Z');
    const due = taskReviewDueAt(from, cal);
    expect(due.getTime() - from.getTime()).toBeGreaterThan(59 * 60 * 1000);
  });

  it('weekend submit rolls review due to next working window', () => {
    const sun = new Date('2026-11-22T04:00:00.000Z');
    const due = taskReviewDueAt(sun, cal);
    expect(due.getTime()).toBeGreaterThan(sun.getTime());
  });
});

describe('impl task state machine', () => {
  it('allows accept only from CHO_NHAN', () => {
    expect(mayAcceptTask('CHO_NHAN')).toBe(true);
    expect(mayAcceptTask('DANG_THUC_HIEN')).toBe(false);
  });
  it('submit in DANG_THUC_HIEN or CAN_SUA', () => {
    expect(maySubmitDeliverable('DANG_THUC_HIEN')).toBe(true);
    expect(maySubmitDeliverable('CAN_SUA')).toBe(true);
    expect(maySubmitDeliverable('CHO_NHAN')).toBe(false);
  });
  it('rejects submit without a positive worked-hours value', () => {
    expect(() => requireWorkedHours(undefined)).toThrow('Vui lòng nhập số giờ đã làm.');
    expect(() => requireWorkedHours(null)).toThrow('Vui lòng nhập số giờ đã làm.');
    expect(() => requireWorkedHours('')).toThrow('Vui lòng nhập số giờ đã làm.');
    expect(() => requireWorkedHours(0)).toThrow('Vui lòng nhập số giờ đã làm.');
    expect(() => requireWorkedHours(-2)).toThrow('Vui lòng nhập số giờ đã làm.');
    expect(requireWorkedHours(1.5)).toBe(1.5);
    expect(requireWorkedHours('2')).toBe(2);
  });
  it('attributes the hours log to the task assignee', () => {
    expect(hoursLogStaffId(5, 9)).toBe(5);
    expect(hoursLogStaffId(null, 9)).toBe(9);
  });
  it('review only in CHO_NGHIEM_THU', () => {
    expect(mayReviewTask('CHO_NGHIEM_THU')).toBe(true);
    expect(mayReviewTask('DANG_THUC_HIEN')).toBe(false);
  });
});

describe('impl task KPI deadline end of day Saigon', () => {
  it('submission same day before end is on time', () => {
    const end = endOfDeadlineDaySaigon('2026-11-27');
    expect(end).not.toBeNull();
    const submit = new Date('2026-11-27T10:00:00+07:00');
    expect(isOnTimeVsDeadline(submit, '2026-11-27')).toBe(true);
  });
  it('submission next calendar day is late', () => {
    const submit = new Date('2026-11-28T00:30:00+07:00');
    expect(isOnTimeVsDeadline(submit, '2026-11-27')).toBe(false);
  });
  it('prefers scheduled_due_at over the end of the deadline date', () => {
    const submit = new Date('2026-11-27T11:00:00+07:00');
    expect(isOnTimeVsDeadline(submit, '2026-11-27', '2026-11-27T10:00:00+07:00')).toBe(false);
    expect(isOnTimeVsDeadline(submit, '2026-11-26', '2026-11-27T12:00:00+07:00')).toBe(true);
  });
});

describe('activation SLA indicator', () => {
  it('late when activated after due', () => {
    const due = '2026-11-20T04:00:00.000Z';
    const act = '2026-11-20T06:00:00.000Z';
    const out = slaActivationIndicator(new Date(act), due, act);
    expect(out.state).toBe('late');
  });
  it('on_time when activated before due', () => {
    const due = '2026-11-20T08:00:00.000Z';
    const act = '2026-11-20T04:00:00.000Z';
    const out = slaActivationIndicator(new Date(act), due, act);
    expect(out.state).toBe('on_time');
  });
  it('pending / overdue when not yet activated', () => {
    const due = '2026-11-20T08:00:00.000Z';
    expect(slaActivationIndicator(new Date('2026-11-20T04:00:00.000Z'), due, null).state).toBe('pending');
    expect(slaActivationIndicator(new Date('2026-11-20T10:00:00.000Z'), due, null).state).toBe('overdue');
  });
  it('derives due from approval when stored column null', () => {
    const approved = '2026-11-20T02:00:00.000Z';
    const dueIso = resolveActivationDueIso(null, approved, cal);
    expect(dueIso).not.toBeNull();
    expect(slaActivationIndicator(new Date(approved), dueIso, null).state).toBe('pending');
  });
});

describe('accept overdue flag', () => {
  it('true when still CHO_NHAN past accept_due', () => {
    const now = new Date('2026-11-20T08:00:00.000Z');
    expect(acceptOverdue(now, 'CHO_NHAN', '2026-11-20T04:00:00.000Z', null)).toBe(true);
  });
});

describe('CR task sync keys', () => {
  const row = {
    id: 1,
    version_id: 1,
    sort_order: 3,
    group_code: 'ADS',
    item_code: 'ADS-01-01',
    title: 'T',
    qty: 1,
    role_id: 'ADS',
    assignee_staff_id: 5,
    deadline: '2026-12-01',
    acceptance_criteria: 'c',
    notes: null,
    planned_hours: 2,
    source: 'quote',
    group_name: null,
  } as ImplPlanRowRow;

  it('source key stable across CR version rows', () => {
    expect(planRowToSourceKey(row)).toBe('ADS|ADS-01-01|3');
    expect(implTaskSourceKey('ADS', 'ADS-01-01', 3)).toBe('ADS|ADS-01-01|3');
  });

  it('detects assignee change and new rows', () => {
    const existing: TaskSyncExisting[] = [
      {
        id: 10,
        status: 'DANG_THUC_HIEN',
        source_key: 'ADS|ADS-01-01|3',
        assignee_staff_id: 5,
        deadline: '2026-12-01',
        planned_hours: 2,
        acceptance_criteria: 'c',
        notes: null,
        title: 'T',
        qty: 1,
        role_id: 'ADS',
        group_code: 'ADS',
        item_code: 'ADS-01-01',
        plan_row_id: 1,
      },
    ];
    const changed = { ...row, assignee_staff_id: 8 };
    expect(assigneeChanged(existing[0], changed)).toBe(true);
    expect(taskNeedsFieldUpdate(existing[0], changed)).toBe(true);
    const row2 = { ...row, sort_order: 4, item_code: 'ADS-02-01' };
    expect(newRowsForInsert(existing, [row, row2])).toHaveLength(1);
    const keys = new Set([planRowToSourceKey(row)]);
    expect(removedSourceKeys(keys, existing)).toHaveLength(0);
  });
});

describe('free hours with tasks + unactivated plans', () => {
  it('combines committed elsewhere and this plan draft hours', () => {
    const committedTasks = 50;
    const committedPlan = 30;
    const thisPlan = 20;
    const { free_hours } = freeHoursRemaining(198, committedTasks + committedPlan, thisPlan);
    expect(free_hours).toBe(198 - 80 - 20);
  });
});