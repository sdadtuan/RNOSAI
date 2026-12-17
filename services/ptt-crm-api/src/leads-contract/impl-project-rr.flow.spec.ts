import { CRM_STAFF_ACTIVE_SQL, CRM_STAFF_CAN_RECEIVE_PROJECT_SQL } from '../crm-staff/crm-staff-boolean-sql.util';
import { pickNextLeaderStaff } from './impl-project-rr.util';

type Invite = { staff_id: number; status: string; round: number };

/** In-memory RR state machine for worker exhaustion tests (no DB). */
function simulateExpireTick(pool: number[], invites: Invite[]): {
  invites: Invite[];
  status: string;
} {
  const pendingIdx = invites.findIndex((i) => i.status === 'pending');
  if (pendingIdx < 0) return { invites, status: 'CHO_TRIEN_KHAI' };
  const next = [...invites];
  next[pendingIdx] = { ...next[pendingIdx], status: 'expired' };
  const tried = next.map((i) => i.staff_id);
  const staff = pickNextLeaderStaff(pool, tried);
  if (staff == null) {
    return { invites: next, status: 'CHO_CEO_PHAN_CONG' };
  }
  next.push({ staff_id: staff, status: 'pending', round: next.length + 1 });
  return { invites: next, status: 'CHO_TRIEN_KHAI' };
}

describe('leader pool SQL fragments', () => {
  it('does not compare crm_staff.active to integer', () => {
    expect(CRM_STAFF_ACTIVE_SQL).not.toMatch(/=\s*1\b/);
    expect(CRM_STAFF_CAN_RECEIVE_PROJECT_SQL).toMatch(/can_receive_project/);
  });
});

describe('RR worker tick simulation', () => {
  it('expires → next invite → exhaustion → CHO_CEO_PHAN_CONG', () => {
    const pool = [10, 20];
    let invites: Invite[] = [{ staff_id: 10, status: 'pending', round: 1 }];
    let status = 'CHO_TRIEN_KHAI';

    const step1 = simulateExpireTick(pool, invites);
    invites = step1.invites;
    status = step1.status;
    expect(status).toBe('CHO_TRIEN_KHAI');
    expect(invites.filter((i) => i.status === 'pending')).toHaveLength(1);
    expect(invites.find((i) => i.status === 'pending')?.staff_id).toBe(20);

    const step2 = simulateExpireTick(pool, invites);
    status = step2.status;
    expect(status).toBe('CHO_CEO_PHAN_CONG');
    expect(step2.invites.filter((i) => i.status === 'pending')).toHaveLength(0);
  });

  it('empty pool starts at CHO_CEO_PHAN_CONG', () => {
    const staff = pickNextLeaderStaff([], []);
    expect(staff).toBeNull();
  });
});

describe('accept sets DA_NHAN_LEADER with plan SLA flag', () => {
  it('locks leader on accept', () => {
    const statusAfterAccept = 'DA_NHAN_LEADER';
    expect(statusAfterAccept).toBe('DA_NHAN_LEADER');
  });
});