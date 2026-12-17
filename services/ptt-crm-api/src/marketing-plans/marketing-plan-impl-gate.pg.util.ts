import type { PoolClient } from 'pg';
import {
  evaluateImplGate,
  type MarketingPlanImplGate,
  parseSectionsJson,
  sectionsDoneCount,
} from './marketing-plan-sections.util';
import { MP_WORKSPACE_DDL } from './marketing-plan-workspace.pg';

export async function loadOfficialMarketingPlanGate(
  client: PoolClient,
  leadId: number,
): Promise<MarketingPlanImplGate> {
  await client.query(MP_WORKSPACE_DDL);
  const result = await client.query(
    `SELECT id, mp_gate_required, mp_workflow_status, mp_sections_json
       FROM crm_marketing_plans
      WHERE lead_id = $1 AND plan_kind = 'official'
      ORDER BY id DESC
      LIMIT 1`,
    [leadId],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return evaluateImplGate({});
  const sections = parseSectionsJson(row.mp_sections_json);
  return evaluateImplGate({
    plan_id: Number(row.id),
    mp_gate_required: row.mp_gate_required,
    mp_workflow_status: String(row.mp_workflow_status ?? 'draft'),
    sections_done: sectionsDoneCount(sections),
  });
}

export const MARKETING_PLAN_GATE_ERROR = 'marketing_plan_gate';
