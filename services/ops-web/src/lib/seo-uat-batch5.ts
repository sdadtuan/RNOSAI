const SERP_BLOCKED = /serp_scrape_denied|marketplace_or_serp_denied/i;

export function translateSeoJobError(error: unknown): string {
  const text = String(error ?? '').trim();
  if (!text) return 'Bước SEO gặp lỗi không xác định.';
  if (SERP_BLOCKED.test(text) || /google\.com\/search/i.test(text)) {
    return 'Nguồn SERP bị chặn: hệ thống không cào Google. Thứ hạng giữ nguyên số đo hợp lệ trước đó. Hãy dùng DataForSEO hoặc nhập CSV thứ hạng.';
  }
  if (/invalid input syntax for type integer/i.test(text)) {
    return 'Dữ liệu ghi vào cột số nguyên không hợp lệ (trống, NaN hoặc số thập phân). Job đã dừng ghi giá trị rác; hãy chạy lại sau khi nguồn trả số nguyên.';
  }
  if (/monthly_cap|vượt trần chi phí AI/i.test(text)) {
    return 'Đã vượt trần chi phí AI SEO trong tháng. Hệ thống đã chặn gọi OpenAI.';
  }
  return text.replace(/^Bước lỗi:\s*/i, '');
}

export function displaySeoAlertTitle(title: unknown): string {
  const text = String(title ?? '');
  if (/^Bước lỗi:/i.test(text) || SERP_BLOCKED.test(text) || /invalid input syntax for type integer/i.test(text)) {
    return translateSeoJobError(text);
  }
  return text;
}
