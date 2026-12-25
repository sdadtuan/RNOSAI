/** Shared open-critical predicate so Hub, Technical and Reports count the same rows. */
export const OPEN_CRITICAL_SQL = `severity = 'critical' AND status NOT IN ('closed', 'verified')`;

export function openCriticalCountSql(schema: string, customerParam?: string): string {
  const scope = customerParam ? ` AND customer_id = ${customerParam}` : '';
  return `SELECT COUNT(*) AS c FROM ${schema}.seo_technical_issues WHERE ${OPEN_CRITICAL_SQL}${scope}`;
}
