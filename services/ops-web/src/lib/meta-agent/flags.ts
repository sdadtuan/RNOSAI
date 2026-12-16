const TRUTHY = ['1', 'true', 'yes', 'on'];

/** Cờ nhóm Meta Ads Agent. Mặc định tắt. */
export function metaAgentEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_ENABLED ?? '0').trim().toLowerCase());
}

/** Trang Đề xuất & hành động (GĐ2 C19). Mặc định tắt. */
export function metaAgentRecommendationsEnabled(): boolean {
  return TRUTHY.includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_RECOMMENDATIONS_ENABLED ?? '0').trim().toLowerCase(),
  );
}

/** Trang Hàng duyệt (GĐ2 C19). Mặc định tắt. */
export function metaAgentApprovalsEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_APPROVALS_ENABLED ?? '0').trim().toLowerCase());
}
