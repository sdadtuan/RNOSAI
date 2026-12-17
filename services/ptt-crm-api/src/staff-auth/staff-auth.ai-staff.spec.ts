import { StaffAuthService } from './staff-auth.service';

function svcWith(rows: { can_receive_solution: boolean; is_ai_agent: boolean; active: boolean } | null) {
  const db = {
    query: jest.fn(async (sql: string) => {
      if (/can_receive_solution, FALSE\) AS flag/.test(sql)) return { rows: rows ? [{ flag: rows.can_receive_solution }] : [] };
      if (/is_ai_agent, FALSE\) AS flag/.test(sql)) return { rows: rows && rows.active ? [{ flag: rows.is_ai_agent }] : [] };
      return { rows: [] };
    }),
  };
  const svc = Object.create(StaffAuthService.prototype) as StaffAuthService;
  Object.defineProperty(svc, 'db', { value: db });
  return svc;
}
const user = { sub: 'u', email: 'x@y', display_name: 'X', position_id: 1, token_type: 'access', iat: 0, exp: 0 } as never;

describe('StaffAuthService.canReceiveSolution (AI staff)', () => {
  it('human with the flag can claim', async () => {
    expect(await svcWith({ can_receive_solution: true, is_ai_agent: false, active: true }).canReceiveSolution(user)).toBe(true);
  });
  it('human without the flag cannot claim', async () => {
    expect(await svcWith({ can_receive_solution: false, is_ai_agent: false, active: true }).canReceiveSolution(user)).toBe(false);
  });
  it('active AI staff can claim the case it was given', async () => {
    expect(await svcWith({ can_receive_solution: false, is_ai_agent: true, active: true }).canReceiveSolution(user)).toBe(true);
  });
  it('inactive AI staff cannot claim', async () => {
    expect(await svcWith({ can_receive_solution: false, is_ai_agent: true, active: false }).canReceiveSolution(user)).toBe(false);
  });
});
