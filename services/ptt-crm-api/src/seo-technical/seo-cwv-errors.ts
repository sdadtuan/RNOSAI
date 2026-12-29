export function translateCwvError(raw: string): string {
  const text = String(raw ?? '');
  if (text.includes('pagespeed_api_key_missing')) {
    return 'Chưa cấu hình PageSpeed API key (PAGESPEED_API_KEY hoặc SEO_PAGESPEED_API_KEY). Thêm key trên máy chủ, hoặc bật PTT_CWV_STUB=1 trên môi trường thử.';
  }
  if (text.includes('pagespeed_http_')) {
    return `PageSpeed trả lỗi. ${text}`;
  }
  if (/timeout|AbortError|aborted/i.test(text)) {
    return 'PageSpeed hết thời gian chờ. Thử lại sau.';
  }
  if (/seo_cwv_snapshots|42P01|42703|seo_schema_not_ready/i.test(text)) {
    return 'Chưa sẵn sàng schema CWV. Cần bảng seo_aeo.seo_cwv_snapshots (deploy/sql/seo_aeo_gate_d.sql) và liên kết client. Không tự áp dụng SQL lên production.';
  }
  return text;
}

export function pagespeedApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.PAGESPEED_API_KEY ??
    env.GOOGLE_PAGESPEED_API_KEY ??
    env.SEO_PAGESPEED_API_KEY ??
    env.GOOGLE_API_KEY ??
    ''
  ).trim();
}
