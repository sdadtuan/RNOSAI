import { FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL } from './impl-project-rr-heal.sql';
import { mapImplProjectRow } from './impl-project-pg.util';

describe('RR self-heal query', () => {
  it('targets CHO_TRIEN_KHAI without leader or rr_started_at', () => {
    expect(FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL).toMatch(/CHO_TRIEN_KHAI/);
    expect(FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL).toMatch(/rr_started_at IS NULL/);
    expect(FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL).toMatch(/marketing_leader_id IS NULL/);
  });
});

describe('mapImplProjectRow', () => {
  it('maps CHO_TRIEN_KHAI project', () => {
    const row = mapImplProjectRow({
      id: 7,
      lead_id: 42,
      contract_id: 9,
      status: 'CHO_TRIEN_KHAI',
      project_code: null,
      marketing_leader_id: null,
      assigned_at: null,
      accepted_at: null,
      ceo_assigned_by: null,
      ceo_assigned_at: null,
      rr_started_at: null,
      current_invite_id: null,
      plan_sla_due_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    expect(row.lead_id).toBe(42);
    expect(row.status).toBe('CHO_TRIEN_KHAI');
  });
});