import type { SeoNodeResult } from './seo-nodes';

const SERP_BLOCKED = new Set(['serp_scrape_denied', 'marketplace_or_serp_denied']);

export function isSerpBlockedError(error: unknown): boolean {
  const text = String(error ?? '');
  return [...SERP_BLOCKED].some((code) => text.includes(code));
}

export function translateSeoJobError(error: unknown): string {
  const text = String(error ?? '').trim();
  if (!text) return 'Bước SEO gặp lỗi không xác định.';
  if (isSerpBlockedError(text) || /google\.com\/search/i.test(text)) {
    return 'Nguồn SERP bị chặn: hệ thống không cào Google. Thứ hạng giữ nguyên số đo hợp lệ trước đó. Hãy dùng DataForSEO hoặc nhập CSV thứ hạng.';
  }
  if (/invalid input syntax for type integer/i.test(text)) {
    return 'Dữ liệu ghi vào cột số nguyên không hợp lệ (trống, NaN hoặc số thập phân). Job đã dừng ghi giá trị rác; hãy chạy lại sau khi nguồn trả số nguyên.';
  }
  if (/monthly_cap|vượt trần/i.test(text)) {
    return 'Đã vượt trần chi phí AI SEO trong tháng. Hệ thống đã chặn gọi OpenAI.';
  }
  return text.replace(/^Bước lỗi:\s*/i, '');
}

export function serpFallbackResult(
  error: string,
  previous: Array<{ keyword: string; previous: number | null }>,
): SeoNodeResult {
  return {
    status: 'ok',
    output: {
      serp_blocked: true,
      error_code: error,
      message_vi: translateSeoJobError(error),
      kept_previous: previous,
      rows: [],
      persist: { kind: 'ranks', rows: [] },
    },
    costs: [],
  };
}
