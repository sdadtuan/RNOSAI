import { LeadsFunnelPgRepository } from './leads-funnel-pg.repository';

/* eslint-disable @typescript-eslint/no-explicit-any */
function makeRepo(row: { can_receive_solution: boolean; is_ai_agent: boolean; active?: boolean }) {
  const repo = new LeadsFunnelPgRepository({ databaseUrl: 'postgres://unused' } as never);
  const db = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('can_receive_solution')) return { rows: [{ flag: row.can_receive_solution }] };
      if (sql.includes('is_ai_agent')) return { rows: row.active === false ? [] : [{ flag: row.is_ai_agent }] };
      if (sql.includes('active IS TRUE')) return { rows: row.active === false ? [] : [{ ok: 1 }] };
      return { rows: [] };
    }),
  };
  (repo as any).pool = db;
  return repo;
}

describe('AI staff may take the Solution case it was given (Giao AI)', () => {
  it('a normal pool member still qualifies', async () => {
    expect(await makeRepo({ can_receive_solution: true, is_ai_agent: false }).isSolutionPoolMember(5)).toBe(true);
  });
  it('a staff without the flag and not AI does not qualify', async () => {
    expect(await makeRepo({ can_receive_solution: false, is_ai_agent: false }).isSolutionPoolMember(5)).toBe(false);
  });
  it('AI staff qualifies without joining the automatic pool flag', async () => {
    expect(await makeRepo({ can_receive_solution: false, is_ai_agent: true }).isSolutionPoolMember(128)).toBe(true);
  });
  it('inactive AI staff does not qualify', async () => {
    expect(await makeRepo({ can_receive_solution: false, is_ai_agent: true, active: false }).isSolutionPoolMember(128)).toBe(false);
  });
});
