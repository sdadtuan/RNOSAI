import type { PoolClient } from 'pg';
import { formatImplPlanTimestamp } from './impl-plan-date.util';

export type ImplProjectRow = {
  id: number;
  lead_id: number;
  contract_id: number | null;
  project_code: string | null;
  status: string;
  marketing_leader_id: number | null;
  assigned_at: string | null;
  accepted_at: string | null;
  ceo_assigned_by: number | null;
  ceo_assigned_at: string | null;
  rr_started_at: string | null;
  current_invite_id: number | null;
  plan_sla_due_at: string | null;
  created_at: string;
  updated_at: string;
};

export function mapImplProjectRow(row: Record<string, unknown>): ImplProjectRow {
  return {
    id: Number(row.id),
    lead_id: Number(row.lead_id),
    contract_id: row.contract_id != null ? Number(row.contract_id) : null,
    project_code: row.project_code != null ? String(row.project_code) : null,
    status: String(row.status ?? 'CHO_TRIEN_KHAI'),
    marketing_leader_id: row.marketing_leader_id != null ? Number(row.marketing_leader_id) : null,
    assigned_at: formatImplPlanTimestamp(row.assigned_at),
    accepted_at: formatImplPlanTimestamp(row.accepted_at),
    ceo_assigned_by: row.ceo_assigned_by != null ? Number(row.ceo_assigned_by) : null,
    ceo_assigned_at: formatImplPlanTimestamp(row.ceo_assigned_at),
    rr_started_at: formatImplPlanTimestamp(row.rr_started_at),
    current_invite_id: row.current_invite_id != null ? Number(row.current_invite_id) : null,
    plan_sla_due_at: formatImplPlanTimestamp(row.plan_sla_due_at),
    created_at: formatImplPlanTimestamp(row.created_at) ?? '',
    updated_at: formatImplPlanTimestamp(row.updated_at) ?? '',
  };
}

/** Idempotent upsert when contract is approved — status CHO_TRIEN_KHAI. */
export async function upsertImplProjectOnContractApprove(
  client: PoolClient,
  leadId: number,
  contractId: number,
  ts: string,
): Promise<ImplProjectRow> {
  const result = await client.query(
    `INSERT INTO crm_impl_projects (lead_id, contract_id, status, created_at, updated_at)
     VALUES ($1, $2, 'CHO_TRIEN_KHAI', $3::timestamptz, $3::timestamptz)
     ON CONFLICT (lead_id) DO UPDATE
       SET contract_id = COALESCE(EXCLUDED.contract_id, crm_impl_projects.contract_id),
           status = CASE
             WHEN crm_impl_projects.status IN ('COMPLETED', 'CANCELLED') THEN crm_impl_projects.status
             WHEN crm_impl_projects.marketing_leader_id IS NOT NULL OR crm_impl_projects.tasks_activated_at IS NOT NULL
               THEN crm_impl_projects.status
             ELSE 'CHO_TRIEN_KHAI'
           END,
           updated_at = $3::timestamptz
     RETURNING *`,
    [leadId, contractId, ts],
  );
  return mapImplProjectRow(result.rows[0] as Record<string, unknown>);
}