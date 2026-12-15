/** Cờ nhóm Meta Ads Agent. Mặc định tắt. */
export function metaAgentEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_ENABLED ?? '0').trim().toLowerCase(),
  );
}
