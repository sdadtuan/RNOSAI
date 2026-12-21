/** Type-safe SQL fragments for crm_staff boolean columns (PostgreSQL). */

export const CRM_STAFF_ACTIVE_SQL = 'COALESCE(active, FALSE) IS TRUE';

export const CRM_STAFF_CAN_RECEIVE_PROJECT_SQL = 'COALESCE(can_receive_project, FALSE) IS TRUE';

export function sqlCrmStaffActive(columnRef = 'active'): string {
  return `COALESCE(${columnRef}, FALSE) IS TRUE`;
}

export function sqlCrmStaffCanReceiveProject(columnRef = 'can_receive_project'): string {
  return `COALESCE(${columnRef}, FALSE) IS TRUE`;
}