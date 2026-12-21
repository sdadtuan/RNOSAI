import {
  assigneeCapacityFreeHours,
  computeStaffWorkloadMetrics,
  DEFAULT_WORKLOAD_TASK_THRESHOLDS,
  isOpenImplTaskStatus,
  loadPctFromPlanned,
  monthlyFreeHours,
  openTaskCountFromParts,
  pctOrNull,
  resolveWorkloadTaskThresholds,
  workloadStatusFromOpenTasks,
  WorkloadThresholdError,
} from './staff-workload.util';

const TH = DEFAULT_WORKLOAD_TASK_THRESHOLDS;

describe('workload status from open task count', () => {
  it('maps default boundaries 0–2 / 3–4 / 5–6 / ≥7', () => {
    expect(workloadStatusFromOpenTasks(0, TH)).toBe('ranh');
    expect(workloadStatusFromOpenTasks(2, TH)).toBe('ranh');
    expect(workloadStatusFromOpenTasks(3, TH)).toBe('vua');
    expect(workloadStatusFromOpenTasks(4, TH)).toBe('vua');
    expect(workloadStatusFromOpenTasks(5, TH)).toBe('ban');
    expect(workloadStatusFromOpenTasks(6, TH)).toBe('ban');
    expect(workloadStatusFromOpenTasks(7, TH)).toBe('qua_tai');
  });

  it('honors custom integer thresholds', () => {
    const custom = { free_max_tasks: 1, medium_max_tasks: 3, busy_max_tasks: 5 };
    expect(workloadStatusFromOpenTasks(0, custom)).toBe('ranh');
    expect(workloadStatusFromOpenTasks(1, custom)).toBe('ranh');
    expect(workloadStatusFromOpenTasks(2, custom)).toBe('vua');
    expect(workloadStatusFromOpenTasks(3, custom)).toBe('vua');
    expect(workloadStatusFromOpenTasks(4, custom)).toBe('ban');
    expect(workloadStatusFromOpenTasks(5, custom)).toBe('ban');
    expect(workloadStatusFromOpenTasks(6, custom)).toBe('qua_tai');
  });
});

describe('open task definition', () => {
  it('excludes HOAN_THANH and HUY', () => {
    expect(isOpenImplTaskStatus('CHO_NHAN')).toBe(true);
    expect(isOpenImplTaskStatus('DANG_THUC_HIEN')).toBe(true);
    expect(isOpenImplTaskStatus('CHO_NGHIEM_THU')).toBe(true);
    expect(isOpenImplTaskStatus('CAN_SUA')).toBe(true);
    expect(isOpenImplTaskStatus('HOAN_THANH')).toBe(false);
    expect(isOpenImplTaskStatus('HUY')).toBe(false);
    expect(
      openTaskCountFromParts({
        cho_nhan: 1,
        dang_lam: 1,
        cho_nghiem_thu: 1,
        can_sua: 1,
        hoan_thanh: 9,
        huy: 4,
      }),
    ).toBe(4);
  });
});

describe('task threshold validation', () => {
  it('accepts ordered integers and rejects gaps or fractions', () => {
    expect(resolveWorkloadTaskThresholds({ free_max_tasks: 0, medium_max_tasks: 0, busy_max_tasks: 3 }, TH)).toEqual({
      free_max_tasks: 0,
      medium_max_tasks: 0,
      busy_max_tasks: 3,
    });
    expect(() => resolveWorkloadTaskThresholds({ free_max_tasks: 5, medium_max_tasks: 4 }, TH)).toThrow(
      WorkloadThresholdError,
    );
    expect(() => resolveWorkloadTaskThresholds({ busy_max_tasks: 1.5 }, TH)).toThrow('số nguyên');
    expect(() => resolveWorkloadTaskThresholds({ free_max_tasks: -1 }, TH)).toThrow(WorkloadThresholdError);
  });
});

describe('monthly free hours', () => {
  it('uses max(planned, actual) against standard 198', () => {
    expect(monthlyFreeHours(198, 120, 80)).toBe(78);
    expect(monthlyFreeHours(198, 80, 120)).toBe(78);
    expect(monthlyFreeHours(198, 220, 10)).toBe(0);
  });
});

describe('assignee capacity (Phase 4)', () => {
  it('subtracts committed and this plan, clamps free_hours', () => {
    const o = assigneeCapacityFreeHours(198, 120, 90);
    expect(o.free_hours).toBe(0);
    expect(o.overload).toBe(true);
    const ok = assigneeCapacityFreeHours(198, 40, 30);
    expect(ok.free_hours).toBe(128);
    expect(ok.overload).toBe(false);
  });
});

describe('computeStaffWorkloadMetrics board vs picker', () => {
  it('same open count matches even when planned hours differ', () => {
    const board = computeStaffWorkloadMetrics(198, 160, 170, TH, 5);
    expect(board.open_task_count).toBe(5);
    expect(board.workload_status).toBe('ban');
    expect(board.overload).toBe(false);
    expect(board.load_pct).toBeCloseTo(80.81, 2);

    const picker = computeStaffWorkloadMetrics(198, 160, 170, TH, 5);
    expect(picker.workload_status).toBe(board.workload_status);
    expect(picker.open_task_count).toBe(board.open_task_count);
  });

  it('200 planned hours with 1 open task is still ranh', () => {
    const m = computeStaffWorkloadMetrics(198, 200, 0, TH, 1);
    expect(m.load_pct).toBeCloseTo(101.01, 2);
    expect(m.free_hours).toBe(0);
    expect(m.workload_status).toBe('ranh');
    expect(m.overload).toBe(false);
    expect(m.open_task_count).toBe(1);
  });

  it('does not let planned hours change a shared open count', () => {
    const light = computeStaffWorkloadMetrics(198, 10, 0, TH, 3);
    const heavy = computeStaffWorkloadMetrics(198, 400, 0, TH, 3);
    expect(light.workload_status).toBe('vua');
    expect(heavy.workload_status).toBe(light.workload_status);
    expect(heavy.load_pct).toBeGreaterThan(light.load_pct);
  });
});

describe('load pct', () => {
  it('planned over standard', () => {
    expect(loadPctFromPlanned(99, 198)).toBe(50);
  });
});

describe('pctOrNull', () => {
  it('returns null for zero denominator', () => {
    expect(pctOrNull(1, 0)).toBeNull();
    expect(pctOrNull(3, 4)).toBe(75);
  });
});
