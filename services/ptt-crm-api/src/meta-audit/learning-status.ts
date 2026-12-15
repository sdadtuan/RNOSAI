/** Map Graph learning_stage_info. Missing fields stay UNKNOWN. */

const KNOWN = new Set(['LEARNING', 'SUCCESS', 'FAIL']);

export function learningStatusFromGraph(
  info: { status?: string | null } | null | undefined,
  options: { running: boolean; dynamicCreative: boolean; accountEligible?: boolean },
): 'LEARNING' | 'SUCCESS' | 'FAIL' | 'UNKNOWN' {
  if (!options.running || options.dynamicCreative || options.accountEligible === false || !info) {
    return 'UNKNOWN';
  }
  const status = String(info.status || '').trim().toUpperCase();
  if (KNOWN.has(status)) return status as 'LEARNING' | 'SUCCESS' | 'FAIL';
  return 'UNKNOWN';
}
