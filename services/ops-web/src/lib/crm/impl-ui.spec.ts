import { describe, expect, it } from 'vitest';
import {
  IMPL_INVITE_STATUS,
  IMPL_PROJECT_STATUS,
  IMPL_REVIEW_STATUS,
  IMPL_TASK_STATUS,
  IMPL_VERSION_STATUS,
  IMPL_WORKLOAD_STATUS,
  implBannerSla,
  implCurrentStep,
  implDefaultTab,
  implGroupLabel,
  implInitials,
  implDueEarlyWarning,
  implHanIso,
  implKhTt,
  implLabel,
  implSlotLabel,
  implTaskLate,
  implTaskRollup,
  implNowWhat,
  implPctTone,
  implSlaPill,
} from './impl-ui';

const RAW = [
  'CHO_TRIEN_KHAI',
  'CHO_CEO_PHAN_CONG',
  'DA_NHAN_LEADER',
  'DANG_LAP_KE_HOACH',
  'CHO_CEO_DUYET_KE_HOACH',
  'DA_DUYET_KE_HOACH',
  'DANG_TRIEN_KHAI',
  'CHO_NHAN',
  'DANG_THUC_HIEN',
  'CHO_NGHIEM_THU',
  'CAN_SUA',
  'HOAN_THANH',
  'HUY',
  'draft',
  'submitted',
  'approved',
  'returned',
  'superseded',
  'ranh',
  'vua',
  'ban',
  'qua_tai',
];

function assertClean(map: Record<string, string>) {
  for (const code of Object.keys(map)) {
    const label = implLabel(map, code, '—');
    expect(label).not.toBe(code);
    expect(label).not.toMatch(/^[A-Za-z0-9_]+$/);
    expect(RAW).not.toContain(label);
  }
}

describe('impl labels', () => {
  it('maps every internal code to a Vietnamese label', () => {
    assertClean(IMPL_PROJECT_STATUS);
    assertClean(IMPL_TASK_STATUS);
    assertClean(IMPL_VERSION_STATUS);
    assertClean(IMPL_WORKLOAD_STATUS);
    assertClean(IMPL_REVIEW_STATUS);
    assertClean(IMPL_INVITE_STATUS);
    expect(implLabel(IMPL_PROJECT_STATUS, 'DA_DUYET_KE_HOACH')).toBe('Đã duyệt');
    expect(implLabel(IMPL_TASK_STATUS, 'NOT_A_CODE')).toBe('Đang xử lý');
    expect(implLabel(IMPL_WORKLOAD_STATUS, 'ranh', '—')).toBe('Rảnh');
  });

  it('resolves the 5-step flow', () => {
    expect(implCurrentStep('CHO_CEO_PHAN_CONG', { tasksActivated: false, tasks: [] }).step).toBe(1);
    expect(implCurrentStep('DANG_LAP_KE_HOACH', { tasksActivated: false, tasks: [] }).step).toBe(2);
    expect(implCurrentStep('CHO_CEO_DUYET_KE_HOACH', { tasksActivated: false, tasks: [] }).step).toBe(3);
    expect(implCurrentStep('DA_DUYET_KE_HOACH', { tasksActivated: false, tasks: [] }).step).toBe(4);
    expect(
      implCurrentStep('DA_DUYET_KE_HOACH', {
        tasksActivated: true,
        tasks: [{ status: 'DANG_THUC_HIEN' }, { status: 'CHO_NGHIEM_THU' }],
      }).step,
    ).toBe(4);
    expect(
      implCurrentStep('DA_DUYET_KE_HOACH', {
        tasksActivated: true,
        tasks: [{ status: 'CHO_NGHIEM_THU' }, { status: 'HOAN_THANH' }],
      }).step,
    ).toBe(5);
    expect(
      implCurrentStep('DA_DUYET_KE_HOACH', {
        tasksActivated: true,
        tasks: [{ status: 'HOAN_THANH' }, { status: 'HUY' }],
      }),
    ).toEqual({ step: 5, allDone: true });
  });

  it('picks the active tab from stage', () => {
    expect(implDefaultTab({ taskCount: 3, leaderAccepted: true })).toBe('tasks');
    expect(implDefaultTab({ taskCount: 0, leaderAccepted: true })).toBe('plan');
    expect(implDefaultTab({ taskCount: 0, leaderAccepted: false })).toBe('history');
  });

  it('writes the single next action in a few words', () => {
    expect(implNowWhat({ status: 'CHO_CEO_PHAN_CONG', canAccept: false, canCeoAssign: true, tasksActivated: false })).toBe(
      'Phân công Marketing Leader',
    );
    expect(implNowWhat({ status: 'CHO_TRIEN_KHAI', canAccept: true, canCeoAssign: false, tasksActivated: false })).toBe(
      'Nhận Project',
    );
    expect(implNowWhat({ status: 'DANG_LAP_KE_HOACH', canAccept: false, canCeoAssign: false, tasksActivated: false })).toBe(
      'Lập & trình kế hoạch',
    );
    expect(
      implNowWhat({
        status: 'CHO_CEO_DUYET_KE_HOACH',
        canAccept: false,
        canCeoAssign: false,
        tasksActivated: false,
        versionLabel: '1.8',
      }),
    ).toBe('Duyệt kế hoạch v1.8');
    expect(
      implNowWhat({ status: 'DA_DUYET_KE_HOACH', canAccept: false, canCeoAssign: false, tasksActivated: false }),
    ).toBe('Kích hoạt danh sách việc');
    expect(
      implNowWhat({ status: 'DA_DUYET_KE_HOACH', canAccept: false, canCeoAssign: false, tasksActivated: true }),
    ).toBe('Theo dõi & nghiệm thu việc');
  });

  it('formats SLA pills', () => {
    const now = Date.parse('2026-11-23T10:00:00+07:00');
    expect(implSlaPill('2026-11-23T10:12:34+07:00', now)).toBe('Còn 12:34');
    expect(implSlaPill('2026-11-23T13:05:00+07:00', now)).toBe('Còn 03:05');
    expect(implSlaPill('2026-11-23T09:00:00+07:00', now)).toBe('Quá hạn');
    expect(implSlaPill(null, now)).toBe('');
    expect(
      implBannerSla(
        {
          status: 'DA_DUYET_KE_HOACH',
          tasksActivated: true,
          tasks: [{ status: 'DANG_THUC_HIEN', accept_overdue: true }],
        },
        now,
      ),
    ).toBe('Quá hạn');
  });

  it('groups catalog codes and hides snake-case keys', () => {
    expect(implGroupLabel('BI')).toBe('BI');
    expect(implGroupLabel('OTHER')).toBe('Khác');
    expect(implGroupLabel(null)).toBe('Khác');
    expect(implGroupLabel('SEO_ONPAGE')).toBe('Khác');
    expect(implGroupLabel('cs', 'Chăm sóc')).toBe('CS');
    expect(implGroupLabel('ADS', 'Quảng cáo')).toBe('Quảng cáo');
    expect(implGroupLabel('WEB')).toBe('WEB');
  });

  it('drops parenthetical tags from avatar initials', () => {
    expect(implInitials('Hoàng Thị Lan (mẫu)')).toBe('HL');
    expect(implInitials('Lan (mẫu)')).toBe('LA');
    expect(implInitials('Mai (mẫu) Anh')).toBe('MA');
    expect(implInitials('(mẫu)')).toBe('?');
  });

  it('labels a scheduled slot and a late hạn', () => {
    expect(implSlotLabel('2026-11-23T10:00:00.000Z')).toBe('23/11 17:00');
    expect(implHanIso({ scheduled_due_at: null, deadline: '2026-11-24' })).toBe('2026-11-24T23:59:59+07:00');
    expect(implTaskLate({ status: 'DANG_THUC_HIEN', scheduled_due_at: '2026-11-23T01:00:00.000Z' }, Date.parse('2026-11-23T02:00:00.000Z'))).toBe(true);
    expect(implTaskLate({ status: 'HOAN_THANH', scheduled_due_at: '2026-11-23T01:00:00.000Z' }, Date.parse('2026-11-23T02:00:00.000Z'))).toBe(false);
    const rollup = implTaskRollup(
      [
        { status: 'CHO_NHAN', scheduled_due_at: '2026-11-23T01:00:00.000Z' },
        { status: 'HOAN_THANH', deadline: '2026-11-23' },
        { status: 'HUY' },
      ],
      Date.parse('2026-11-23T02:00:00.000Z'),
    );
    expect(rollup.total).toBe(2);
    expect(rollup.late).toBe(1);
    expect(rollup.counts.find((item) => item.key === 'CHO_NHAN')?.label).toBe('Chờ nhận');
  });

  it('warns when a hạn is earlier than the calendar finish', () => {
    const warn = implDueEarlyWarning('2026-11-23T01:30:00.000Z', 4, '2026-11-23T02:00:00.000Z');
    expect(warn).toBe('Hạn sớm hơn năng lực lịch');
    expect(implDueEarlyWarning('2026-11-23T01:30:00.000Z', 1, '2026-11-23T03:00:00.000Z')).toBeNull();
  });

  it('formats planned and actual hours once', () => {
    expect(implKhTt(100, 10)).toBe('KH 100h · TT 10h');
    expect(implKhTt(1.5, 0)).toBe('KH 1,5h · TT 0h');
  });

  it('colors percent pills', () => {
    expect(implPctTone(80)).toBe('green');
    expect(implPctTone(50)).toBe('amber');
    expect(implPctTone(49)).toBe('red');
    expect(implPctTone(null)).toBe('muted');
  });
});
