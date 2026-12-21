import { MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL, TASK_STATUS_COUNTS_SQL } from './staff-workload.pg.util';

describe('monthly actual hours SQL', () => {
  it('attributes hour logs to task assignee with typed params', () => {
    expect(MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL).toContain('JOIN crm_impl_tasks t ON t.id = l.task_id');
    expect(MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL).toContain('t.assignee_staff_id AS staff_id');
    expect(MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL).not.toMatch(/GROUP BY l\.staff_id/);
    expect(MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL).toContain('$1::text');
    expect(MONTHLY_ACTUAL_HOURS_BY_ASSIGNEE_SQL).toContain('$2::text');
  });
});

describe('open task count SQL', () => {
  it('counts only live open statuses and does not month-filter that count', () => {
    const openFilter = TASK_STATUS_COUNTS_SQL.split('AS open_count')[0];
    expect(openFilter).toContain("t.status IN ('CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA')");
    expect(openFilter).not.toContain('HOAN_THANH');
    expect(openFilter).not.toContain('HUY');
    expect(openFilter).not.toContain('$1');
    expect(openFilter).not.toContain('$2');
    expect(TASK_STATUS_COUNTS_SQL).toContain("t.status = 'HOAN_THANH'");
  });
});