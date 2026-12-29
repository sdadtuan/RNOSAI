import { ServiceUnavailableException } from '@nestjs/common';
import { Pool } from 'pg';

export const LEAD_TIMEZONE_MISSING = 'ptt_meta_lead_timezone missing; apply gd4-4b-cpql-rev';

/** Lead calendar date in the matched ad-account timezone (fallback Asia/Ho_Chi_Minh). */
export function leadDateSql(
  tenantSql = 'c.tenant_id',
  clientSql = 'l.agency_client_id',
  campaignSql = 'a.campaign_id',
  accountSql = 'NULL',
): string {
  return `(COALESCE(l.received_at, l.created_at) AT TIME ZONE ptt_meta_lead_timezone(${tenantSql}, ${clientSql}, ${campaignSql}, ${accountSql}))::date`;
}

export function leadDateSqlJoined(): string {
  return `(COALESCE(l.received_at, l.created_at) AT TIME ZONE COALESCE(lead_tz.tz, 'Asia/Ho_Chi_Minh'))::date`;
}

export const LEAD_TZ_WITH = `
WITH lead_campaigns AS (
  SELECT DISTINCT c.tenant_id,
         l.agency_client_id AS client_id,
         a.campaign_id
    FROM crm_leads l
    JOIN clients c ON c.id = l.agency_client_id
    LEFT JOIN meta_lead_attribution a
      ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
   WHERE c.tenant_id = $1::uuid
),
lead_tz AS (
  SELECT client_id, campaign_id,
         ptt_meta_lead_timezone(tenant_id, client_id, campaign_id) AS tz
    FROM lead_campaigns
)
`;

export const LEAD_TZ_JOIN = `
LEFT JOIN lead_tz
  ON lead_tz.client_id = l.agency_client_id
 AND lead_tz.campaign_id IS NOT DISTINCT FROM a.campaign_id
`;

export async function requireLeadTimezone(pool: Pool): Promise<void> {
  const result = await pool.query(
    `SELECT to_regprocedure('public.ptt_meta_lead_timezone(uuid,uuid,text,text)') IS NOT NULL AS ok`,
  );
  if (!result.rows[0]?.ok) {
    throw new ServiceUnavailableException({ error: LEAD_TIMEZONE_MISSING });
  }
}
