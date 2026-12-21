/** Projects that missed RR start after contract promote (self-heal candidates). */
export const FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL = `
  SELECT id, lead_id
    FROM crm_impl_projects
   WHERE status = 'CHO_TRIEN_KHAI'
     AND rr_started_at IS NULL
     AND marketing_leader_id IS NULL
     AND current_invite_id IS NULL
   ORDER BY id
   LIMIT $1`;