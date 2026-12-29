/** Lead calendar date in the matched ad-account timezone (fallback Asia/Ho_Chi_Minh). */
export function leadDateSql(
  tenantSql = 'c.tenant_id',
  clientSql = 'l.agency_client_id',
  campaignSql = 'a.campaign_id',
): string {
  return `(COALESCE(l.received_at, l.created_at) AT TIME ZONE ptt_meta_lead_timezone(${tenantSql}, ${clientSql}, ${campaignSql}))::date`;
}
