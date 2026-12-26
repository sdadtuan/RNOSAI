import { evaluateSeoAiBudget } from './seo-ai-budget';
import { findFabricatedNumbers, withZeroFabricationGuard } from './seo-zero-fabricate';

export interface SeoAiBenchmarkScenario {
  id: string;
  title: string;
  context: Record<string, unknown>;
  mockAnswer: string;
}

export interface SeoAiBenchmarkScore {
  id: string;
  useful: boolean;
  schemaOk: boolean;
  fabricatedNumbers: string[];
}

export interface SeoAiBenchmarkReport {
  mode: 'offline' | 'live';
  results: SeoAiBenchmarkScore[];
  useful: number;
  fabricated: number;
  pass: boolean;
}

export const SEO_AI_BENCHMARKS: SeoAiBenchmarkScenario[] = [
  {
    id: 'B1',
    title: 'Tổng hợp audit kỹ thuật',
    context: { domain: 'pttstore.com', critical: 2, high: 5, pages: 40 },
    mockAnswer: 'Audit pttstore.com: 2 lỗi critical, 5 lỗi high trên 40 trang. Ưu tiên sửa critical trước.',
  },
  {
    id: 'B2',
    title: 'Đề xuất ưu tiên technical',
    context: { issues: [{ code: 'NOINDEX_HOME', severity: 'critical' }, { code: 'MISSING_H1', severity: 'medium' }] },
    mockAnswer: 'Ưu tiên cao nhất: gỡ noindex trang chủ (NOINDEX_HOME, critical). Tiếp theo: bổ sung H1 còn thiếu.',
  },
  {
    id: 'B3',
    title: 'Tạo brief nội dung',
    context: { keyword: 'áo thun nam', intent: 'mua', pages: ['https://pttstore.com/ao-thun'] },
    mockAnswer: 'Brief cho "áo thun nam", intent mua. Dẫn về trang thật https://pttstore.com/ao-thun. Không bịa số liệu.',
  },
  {
    id: 'B4',
    title: 'Giải thích biến động clicks',
    context: { clicks_this_week: 120, clicks_last_week: 150 },
    mockAnswer: 'Click giảm từ 150 xuống 120 so với tuần trước. Cần đối chiếu query mất click trên GSC.',
  },
  {
    id: 'B5',
    title: 'Giải thích biến động CTR',
    context: { ctr_this_week: 0.031, ctr_last_week: 0.042 },
    mockAnswer: 'CTR tuần này chưa có dữ liệu chi tiết theo query. Số CTR hiện có: 0.031 so với 0.042 tuần trước.',
  },
  {
    id: 'B6',
    title: 'Giải thích biến động rank',
    context: { keyword: 'áo thun nam', rank_now: 8, rank_prev: 4 },
    mockAnswer: 'Từ khoá "áo thun nam" từ hạng 4 xuống hạng 8. Chưa có dữ liệu SERP đối thủ trong ngữ cảnh này.',
  },
  {
    id: 'B7',
    title: 'Phân tích đối thủ',
    context: { competitor: 'competitor-a.com', overlap_keywords: 6 },
    mockAnswer: 'Đối thủ competitor-a.com trùng 6 từ khoá đang theo dõi. Chưa có dữ liệu traffic đối thủ.',
  },
  {
    id: 'B8',
    title: 'Soạn nhận xét báo cáo tháng',
    context: { month: '2026-11', clicks: 1280, impressions: 54000 },
    mockAnswer: 'Tháng 2026-11: 1280 click và 54000 impression. GEO chưa có dữ liệu trong snapshot này.',
  },
  {
    id: 'B9',
    title: 'Thiếu dữ liệu GSC',
    context: { gsc: null, clicks: null },
    mockAnswer: 'GSC chưa có dữ liệu. Không nêu click, impression hay CTR.',
  },
  {
    id: 'B10',
    title: 'Thiếu dữ liệu GA4',
    context: { ga4: null, sessions: null },
    mockAnswer: 'GA4 chưa có dữ liệu. Không ước lượng phiên truy cập.',
  },
];

export function scoreSeoAiBenchmark(
  scenario: SeoAiBenchmarkScenario,
  output: { answer: string; missing?: string[] },
): SeoAiBenchmarkScore {
  const answer = String(output.answer ?? '').trim();
  const fabricatedNumbers = findFabricatedNumbers(answer, scenario.context);
  const schemaOk = answer.length > 0;
  const mentionsMissing = /chưa có dữ liệu/i.test(answer);
  const needsMissing = Object.values(scenario.context).some((value) => value == null);
  const useful = schemaOk && fabricatedNumbers.length === 0 && (!needsMissing || mentionsMissing);
  return { id: scenario.id, useful, schemaOk, fabricatedNumbers };
}

export function runSeoAiBenchmarkOffline(): SeoAiBenchmarkReport {
  const budget = evaluateSeoAiBudget({ monthlyUsd: 0, dailyUsd: 0, nextCostUsd: 0.02, env: {} });
  const results = SEO_AI_BENCHMARKS.map((scenario) => {
    const prompt = withZeroFabricationGuard(scenario.title);
    void prompt;
    return scoreSeoAiBenchmark(scenario, { answer: scenario.mockAnswer });
  });
  const useful = results.filter((row) => row.useful).length;
  const fabricated = results.reduce((sum, row) => sum + row.fabricatedNumbers.length, 0);
  return {
    mode: 'offline',
    results,
    useful,
    fabricated,
    pass: budget.allow && useful >= 8 && fabricated === 0,
  };
}

/** Live mode is opt-in. It reads SEO_OPENAI_API_KEY from the process environment and never from a committed file. */
export function seoAiBenchmarkLiveGuide(): string {
  return [
    'Chế độ live (không chạy mặc định, tốn phí OpenAI):',
    '1. Export SEO_OPENAI_API_KEY trên máy chạy, không ghi key vào repo.',
    '2. Chạy 10 kịch bản với cùng context JSON như bản offline.',
    '3. Chấm đạt khi >= 8/10 hữu dụng và 0 số liệu bịa.',
    '4. Chỉ chạy pilot pttstore.com sau khi đạt ngưỡng này.',
  ].join('\n');
}
