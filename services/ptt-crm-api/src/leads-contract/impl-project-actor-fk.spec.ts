import { sanitizePgBigintUserId } from '../staff-auth/staff-user-id.util';

describe('impl-project FK actor ids', () => {
  it('uses null for ceo_assigned_by when actor has no crm_staff row (not staff_users id)', () => {
    const authAccountSub = 42;
    const ceoAssignedBy = sanitizePgBigintUserId(null);
    expect(ceoAssignedBy).toBeNull();
    expect(sanitizePgBigintUserId(authAccountSub)).toBe(42);
    expect(ceoAssignedBy).not.toBe(authAccountSub);
  });

  it('rejects zero placeholder for crm_staff FK columns', () => {
    expect(sanitizePgBigintUserId(0)).toBeNull();
  });
});