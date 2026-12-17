import type { PoolClient } from 'pg';
import { seedAndEnrichSectionsFromPlan } from './marketing-plan-lead-prefill.pg';
import { MP_WORKSPACE_DDL } from './marketing-plan-workspace.pg';

/** After cloning/creating an official plan on a newly approved contract, turn the impl gate on. */
export async function stampOfficialMarketingPlanGate(
  client: PoolClient,
  planId: number,
  sourcePlan?: Record<string, unknown> | null,
): Promise<void> {
  await client.query(MP_WORKSPACE_DDL);
  const current = await client.query(`SELECT * FROM crm_marketing_plans WHERE id = $1`, [planId]);
  const row = {
    ...(sourcePlan ?? {}),
    ...((current.rows[0] as Record<string, unknown> | undefined) ?? {}),
  };
  const sections = await seedAndEnrichSectionsFromPlan(client, row);
  await client.query(
    `UPDATE crm_marketing_plans
        SET mp_gate_required = TRUE,
            mp_workflow_status = COALESCE(NULLIF(mp_workflow_status, ''), 'draft'),
            mp_sections_json = CASE
              WHEN mp_sections_json IS NULL OR mp_sections_json = '{}'::jsonb THEN $2::jsonb
              ELSE mp_sections_json
            END,
            updated_at = NOW()
      WHERE id = $1`,
    [planId, JSON.stringify(sections)],
  );
}

export async function ensureOfficialMarketingPlanOnApprove(
  client: PoolClient,
  input: {
    leadId: number;
    lifecycleId: number;
    presalesId: number | null;
    ts: string;
    officialId?: number | null;
    sourcePlan?: Record<string, unknown> | null;
  },
): Promise<number | null> {
  await client.query(MP_WORKSPACE_DDL);
  if (input.officialId && input.officialId > 0) {
    await stampOfficialMarketingPlanGate(client, input.officialId, input.sourcePlan);
    return input.officialId;
  }
  const existing = await client.query(
    `SELECT id FROM crm_marketing_plans
      WHERE lead_id = $1 AND plan_kind = 'official'
      ORDER BY id DESC LIMIT 1`,
    [input.leadId],
  );
  const existingId = Number(existing.rows[0]?.id ?? 0);
  if (existingId > 0) {
    // Already-promoted official plans (leads already in Triển khai) keep their gate flag as-is.
    return existingId;
  }
  const inserted = await client.query(
    `INSERT INTO crm_marketing_plans (
       code, name, status, plan_kind, lead_id, presales_id, lifecycle_id,
       north_star, objectives, notes, created_at, updated_at
     )
     VALUES ($1, $2, 'draft', 'official', $3, $4, $5, '', '', '', $6::timestamptz, $6::timestamptz)
     RETURNING id`,
    [
      `LC-${input.lifecycleId}-OFFICIAL`,
      `Marketing Plan — Lead #${input.leadId} (chính thức)`.slice(0, 200),
      input.leadId,
      input.presalesId,
      input.lifecycleId,
      input.ts,
    ],
  );
  const id = Number(inserted.rows[0].id);
  await client.query(
    `UPDATE crm_service_lifecycle SET marketing_plan_id = $2, updated_at = $3::timestamptz WHERE id = $1`,
    [input.lifecycleId, id, input.ts],
  );
  await stampOfficialMarketingPlanGate(client, id, input.sourcePlan ?? null);
  return id;
}
