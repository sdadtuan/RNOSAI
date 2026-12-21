import { statusAfterAssigneeChange } from '../leads-contract/impl-task-sync.util';
import {
  EXCEPTION_CLOSED_ERROR,
  EXCEPTION_PENDING_ERROR,
  TASK_STATUS_LOCKED_ERROR,
  TASK_STATUS_REVIEW_ERROR,
  adjustmentForTask,
  computeTaskSla,
  exceptionStaffError,
  groupCodeOf,
  isRealCalendarDate,
  millionToVnd,
  nextItemCode,
  parseLooseNumber,
  shouldSeedMissingTasks,
  deriveItemStatus,
  sumPlannedHours,
  taskStatusPatchError,
} from './marketing-execution.util';

describe('marketing-execution.util', () => {
  const start = new Date('2026-12-01T00:00:00Z');
  const due = new Date('2026-12-11T00:00:00Z');
  it('computes SLA bands', () => {
    expect(computeTaskSla({ status: 'DANG_THUC_HIEN', start, due, now: new Date('2026-12-03T00:00:00Z') }).code).toBe('dung_han');
    expect(computeTaskSla({ status: 'DANG_THUC_HIEN', start, due, now: new Date('2026-12-08T00:00:00Z') }).code).toBe('sap_tre');
    expect(computeTaskSla({ status: 'DANG_THUC_HIEN', start, due, now: new Date('2026-12-10T06:00:00Z') }).code).toBe('canh_bao');
    expect(computeTaskSla({ status: 'CHO_NHAN', start, due, now: new Date('2026-12-12T00:00:00Z') }).code).toBe('qua_han');
    expect(computeTaskSla({ status: 'CHO_NGHIEM_THU', start, due }).code).toBe('cho_duyet');
    expect(computeTaskSla({ status: 'HOAN_THANH', start, due }).code).toBe('hoan_thanh');
    expect(computeTaskSla({ status: 'CHO_NHAN', start, due: null }).code).toBe('chua_han');
  });
  it('maps group codes', () => {
    expect(groupCodeOf('', 'SEO-012')).toBe('SEO');
    expect(groupCodeOf('cs', '')).toBe('CS');
  });
  it('parses numbers', () => {
    expect(parseLooseNumber('15.000.000')).toBe(15000000);
    expect(parseLooseNumber('12,5')).toBe(12.5);
    expect(millionToVnd('15')).toBe(15000000);
  });
  it('creates sequential codes', () => {
    expect(nextItemCode('content', ['CNT-001', 'CNT-007'])).toBe('CNT-008');
    expect(nextItemCode('media', [])).toBe('VID-001');
  });

  it('lets only a reviewer set Hoàn thành or Cần sửa, and reopen a closed task', () => {
    expect(taskStatusPatchError('DANG_THUC_HIEN', 'HOAN_THANH', false)).toBe(TASK_STATUS_REVIEW_ERROR);
    expect(taskStatusPatchError('DANG_THUC_HIEN', 'CAN_SUA', false)).toBe(TASK_STATUS_REVIEW_ERROR);
    expect(taskStatusPatchError('DANG_THUC_HIEN', 'CHO_NGHIEM_THU', false)).toBeNull();
    expect(taskStatusPatchError('DANG_THUC_HIEN', 'DANG_THUC_HIEN', false)).toBeNull();
    expect(taskStatusPatchError('HOAN_THANH', 'DANG_THUC_HIEN', false)).toBe(TASK_STATUS_LOCKED_ERROR);
    expect(taskStatusPatchError('HUY', 'CHO_NHAN', false)).toBe(TASK_STATUS_LOCKED_ERROR);
    expect(taskStatusPatchError('HOAN_THANH', 'DANG_THUC_HIEN', true)).toBeNull();
    expect(taskStatusPatchError('DANG_THUC_HIEN', 'HOAN_THANH', true)).toBeNull();
    expect(taskStatusPatchError('CAN_SUA', 'HOAN_THANH', true)).toBeNull();
  });

  it('rejects a second pending exception, a closed task, a bad date, and the same or inactive person', () => {
    expect(EXCEPTION_PENDING_ERROR).toMatch(/Đã có đề xuất đang chờ CEO duyệt/);
    expect(EXCEPTION_CLOSED_ERROR).toMatch(/hoàn thành hoặc đã hủy/);
    expect(isRealCalendarDate('2026-12-05')).toBe(true);
    expect(isRealCalendarDate('2026-02-31')).toBe(false);
    expect(isRealCalendarDate('31/12/2026')).toBe(false);
    expect(isRealCalendarDate('')).toBe(false);
    expect(exceptionStaffError({ requestedId: 4, currentId: 4, exists: true, active: true })).toMatch(/khác người đang phụ trách/);
    expect(exceptionStaffError({ requestedId: 4, currentId: 9, exists: true, active: false })).toMatch(/nghỉ việc/);
    expect(exceptionStaffError({ requestedId: 4, currentId: 9, exists: false, active: false })).toMatch(/Không tìm thấy/);
    expect(exceptionStaffError({ requestedId: null, currentId: 9, exists: false, active: false })).toMatch(/Chọn nhân sự/);
    expect(exceptionStaffError({ requestedId: 4, currentId: 9, exists: true, active: true })).toBeNull();
    expect(exceptionStaffError({ requestedId: 4, currentId: null, exists: true, active: true })).toBeNull();
  });

  it('marks a task adjusted only from an approved exception of that task', () => {
    const rows = [
      { task_id: 7, kind: 'staff', status: 'approved' },
      { task_id: 7, kind: 'deadline', status: 'pending' },
      { task_id: 8, kind: 'deadline', status: 'approved' },
      { task_id: 9, kind: 'staff', status: 'rejected' },
    ];
    expect(adjustmentForTask(7, rows)).toEqual({ adjusted: true, adjusted_note: 'CEO đã duyệt đổi nhân sự' });
    expect(adjustmentForTask(8, rows)).toEqual({ adjusted: true, adjusted_note: 'CEO đã duyệt đổi hạn' });
    expect(adjustmentForTask(9, rows)).toEqual({ adjusted: false, adjusted_note: '' });
    expect(adjustmentForTask(7, [...rows, { task_id: 7, kind: 'deadline', status: 'approved' }]).adjusted_note).toBe(
      'CEO đã duyệt đổi nhân sự · CEO đã duyệt đổi hạn',
    );
  });

  it('seeds missing tasks only when the frozen plan id matches', () => {
    expect(shouldSeedMissingTasks(72, 72)).toBe(true);
    expect(shouldSeedMissingTasks('72', 72)).toBe(true);
    expect(shouldSeedMissingTasks(73, 72)).toBe(false);
    expect(shouldSeedMissingTasks(null, 72)).toBe(false);
    expect(shouldSeedMissingTasks(0, 72)).toBe(false);
  });

  it('sums planned hours unified with Marketing Plan (unit hours × qty)', () => {
    expect(sumPlannedHours([{ planned_hours: 2, qty: 3 }, { planned_hours: 1.25, qty: 1 }, { planned_hours: null, qty: 2 }])).toBe(7.3);
    expect(sumPlannedHours([{ planned_hours: 2 }, { planned_hours: 1.25 }])).toBe(3.3);
  });

  it('auto-derives Execution item status from linked task and submission', () => {
    expect(deriveItemStatus({ currentStatus: 'planned', taskStatus: 'DANG_THUC_HIEN' })).toBe('in_progress');
    expect(deriveItemStatus({ currentStatus: 'in_progress', taskStatus: 'CHO_NGHIEM_THU' })).toBe('submitted');
    expect(deriveItemStatus({ currentStatus: 'submitted', taskStatus: 'HOAN_THANH', reviewStatus: 'approved' })).toBe('approved');
    expect(deriveItemStatus({ currentStatus: 'published', taskStatus: 'HOAN_THANH', reviewStatus: 'approved' })).toBe('published');
    expect(deriveItemStatus({ currentStatus: 'published', taskStatus: 'CAN_SUA', reviewStatus: 'returned' })).toBe('returned');
  });

  it('reuses the Triển Khai reassignment: Chờ nhận and a fresh accept deadline', () => {
    const now = new Date('2026-11-28T02:00:00.000Z');
    const next = statusAfterAssigneeChange(now);
    expect(next.status).toBe('CHO_NHAN');
    expect(next.accept_due_at).toBeInstanceOf(Date);
    expect(next.accept_due_at.getTime()).toBeGreaterThan(now.getTime());
  });
});
