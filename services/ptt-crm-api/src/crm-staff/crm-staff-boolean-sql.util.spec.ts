import {
  CRM_STAFF_ACTIVE_SQL,
  CRM_STAFF_CAN_RECEIVE_PROJECT_SQL,
  sqlCrmStaffActive,
  sqlCrmStaffCanReceiveProject,
} from './crm-staff-boolean-sql.util';

describe('crm_staff boolean SQL predicates', () => {
  it('never compares boolean columns to integers', () => {
    const fragments = [
      CRM_STAFF_ACTIVE_SQL,
      CRM_STAFF_CAN_RECEIVE_PROJECT_SQL,
      sqlCrmStaffActive('s.active'),
      sqlCrmStaffCanReceiveProject('s.can_receive_project'),
    ];
    for (const sql of fragments) {
      expect(sql).not.toMatch(/=\s*1\b/);
      expect(sql).toMatch(/COALESCE/i);
    }
  });
});