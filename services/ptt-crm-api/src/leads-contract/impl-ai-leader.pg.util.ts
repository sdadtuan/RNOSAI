import type { PoolClient } from 'pg';

/**
 * True when the Triển khai project of this lead is led by an active AI staff member
 * (crm_staff.is_ai_agent, active, ai_enabled). Used to let the AI fast path proceed without the
 * CEO official-MP approval / CEO plan approval; human-led projects are never affected.
 */
export async function projectLedByActiveAiStaff(client: PoolClient, leadId: number): Promise<boolean> {
  try {
    const r = await client.query(
      `SELECT 1
         FROM crm_impl_projects p
         JOIN crm_staff s ON s.id = p.marketing_leader_id
        WHERE p.lead_id = $1
          AND s.active IS TRUE
          AND COALESCE(s.is_ai_agent, FALSE) IS TRUE
          AND COALESCE(s.ai_enabled, TRUE) IS TRUE
        LIMIT 1`,
      [leadId],
    );
    return Boolean(r.rows[0]);
  } catch {
    return false;
  }
}
