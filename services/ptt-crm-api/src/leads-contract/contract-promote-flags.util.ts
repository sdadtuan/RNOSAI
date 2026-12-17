/**
 * Legacy phase-1 path: seed crm_svc_tasks from quote rows on contract promote.
 * Default OFF — new approvals must not auto-assign quote delivery tasks.
 */
export function legacyQuoteDeliverySeedOnPromoteEnabled(): boolean {
  return String(process.env.PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY ?? '')
    .trim()
    .toLowerCase() === 'true';
}