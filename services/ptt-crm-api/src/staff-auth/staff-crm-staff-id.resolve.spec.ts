import { resolveCrmStaffIdForFk } from './staff-crm-staff-id.resolve';
import type { StaffJwtPayload } from './staff-jwt.util';

const jwt = (partial: Pick<StaffJwtPayload, 'sub'> & Partial<StaffJwtPayload>): StaffJwtPayload =>
  partial as StaffJwtPayload;

function mockDb(responses: Array<Array<Record<string, unknown>>>) {
  let i = 0;
  return {
    query: jest.fn(async () => ({ rows: responses[i++] ?? [] })),
  };
}

describe('resolveCrmStaffIdForFk', () => {
  it('returns null when JWT sub is staff_users id with no crm_staff row', async () => {
    const db = mockDb([
      [], // email miss
      [], // uuid join miss
    ]);
    const id = await resolveCrmStaffIdForFk(
      db,
      jwt({ sub: '19d722af-0000-4000-8000-000000000042', email: 'admin@ptt.local' }),
    );
    expect(id).toBeNull();
  });

  it('does not treat numeric staff_users id as crm_staff id without roster row', async () => {
    const db = mockDb([
      [], // email miss (SUPER-ADMIN without roster)
      [], // crm_staff id verify miss
    ]);
    const id = await resolveCrmStaffIdForFk(db, jwt({ sub: '99', email: 'admin@ptt.local' }));
    expect(id).toBeNull();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM crm_staff WHERE id = $1'),
      [99],
    );
  });

  it('resolves via email when roster exists', async () => {
    const db = mockDb([[{ id: '15' }]]);
    const id = await resolveCrmStaffIdForFk(
      db,
      jwt({ sub: '19d722af-0000-4000-8000-000000000001', email: 'leader@ptt.vn' }),
    );
    expect(id).toBe(15);
  });

  it('resolves legacy numeric JWT sub only when id exists in crm_staff', async () => {
    const db = mockDb([[{ id: 8 }]]);
    const id = await resolveCrmStaffIdForFk(db, jwt({ sub: '8' }));
    expect(id).toBe(8);
  });
});