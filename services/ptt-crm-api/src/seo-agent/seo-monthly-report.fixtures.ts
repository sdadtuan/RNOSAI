import { MonthData, MonthlySnapshot, NarrativeSections } from './seo-monthly-report.types';
import { buildSnapshot, parseMonth, previousMonth } from './seo-monthly-report.util';

/** Simulated data for tests and sample exports. It never touches a database and is not used by production code paths. */

export function simulatedMonth(month: string, scale = 1): MonthData {
  const period = parseMonth(month)!;
  const gscDaily = Array.from({ length: period.days }, (_, i) => {
    const day = String(i + 1).padStart(2, '0');
    const impressions = Math.round((300 + i * 7 + (i % 5) * 20) * scale);
    return { day: `${period.month}-${day}`, clicks: Math.round(impressions * 0.04), impressions, position: 12 - (i % 4) * 0.5 };
  });
  return {
    cwv: [
      { url: 'https://example.vn/', device: 'Mobile', measuredAt: `${period.month}-10T03:00:00.000Z`, performance: 82 * scale, lcpMs: 2100, cls: 0.05, inpMs: 180, ttfbMs: null },
      { url: 'https://example.vn/san-pham', device: 'Mobile', measuredAt: `${period.month}-11T03:00:00.000Z`, performance: 61 * scale, lcpMs: 3400, cls: 0.12, inpMs: 240, ttfbMs: null },
      { url: 'https://example.vn/lien-he', device: 'Mobile', measuredAt: `${period.month}-12T03:00:00.000Z`, performance: 74 * scale, lcpMs: 2300, cls: 0.02, inpMs: 150, ttfbMs: null },
    ],
    gscDaily,
    gscWindows: [{ start: `${period.month}-01`, end: `${period.month}-07` }, { start: `${period.month}-08`, end: `${period.month}-14` }],
    gscQueries: [
      { key: 'mua giay the thao', clicks: Math.round(120 * scale), impressions: Math.round(2400 * scale), position: 6.4 },
      { key: 'giay chay bo nam', clicks: Math.round(80 * scale), impressions: Math.round(1900 * scale), position: 9.1 },
      { key: 'cua hang giay ha noi', clicks: Math.round(35 * scale), impressions: Math.round(900 * scale), position: 11.8 },
    ],
    gscPages: [
      { key: 'https://example.vn/', clicks: Math.round(150 * scale), impressions: Math.round(3000 * scale), position: 7.2 },
      { key: 'https://example.vn/san-pham', clicks: Math.round(60 * scale), impressions: Math.round(1500 * scale), position: 10.3 },
    ],
    issues: [
      { group: 'technical', code: 'MISSING_TITLE', url: 'https://example.vn/lien-he', severity: 'high', status: 'Phát hiện', detectedAt: `${period.month}-05T02:00:00.000Z`, fixedAt: null },
      { group: 'technical', code: 'SLOW_LCP', url: 'https://example.vn/san-pham', severity: 'medium', status: 'Đã sửa', detectedAt: `${period.month}-03T02:00:00.000Z`, fixedAt: `${period.month}-20T02:00:00.000Z` },
      { group: 'technical', code: 'DUPLICATE_H1', url: 'https://example.vn/', severity: 'low', status: 'Đang xử lý', detectedAt: `${period.month}-06T02:00:00.000Z`, fixedAt: null },
      { group: 'geo', code: 'NO_FAQ_SCHEMA', url: 'https://example.vn/', severity: 'medium', status: 'Phát hiện', detectedAt: `${period.month}-07T02:00:00.000Z`, fixedAt: null },
    ],
    technicalAudit: { score: 78.5 * Math.min(scale, 1.2), pagesChecked: 120, date: `${period.month}-15` },
    geoAudit: { score: null, pagesChecked: 40, date: `${period.month}-16` },
    geo: [
      { prompt: 'giày chạy bộ tốt nhất', engine: 'ChatGPT', brandMentioned: true, mentionPosition: 2, competitors: ['Biti\'s'], checkedAt: `${period.month}-12T04:00:00.000Z`, citedSources: ['example.vn'] },
      { prompt: 'giày chạy bộ tốt nhất', engine: 'Gemini', brandMentioned: false, mentionPosition: null, competitors: ['Nike'], checkedAt: `${period.month}-12T04:00:00.000Z`, citedSources: [] },
      { prompt: 'cửa hàng giày Hà Nội', engine: 'Perplexity', brandMentioned: true, mentionPosition: 1, competitors: [], checkedAt: `${period.month}-12T04:00:00.000Z`, citedSources: ['example.vn'] },
      { prompt: 'cửa hàng giày Hà Nội', engine: 'ChatGPT', brandMentioned: false, mentionPosition: null, competitors: [], checkedAt: `${period.month}-12T04:00:00.000Z`, citedSources: [] },
    ],
    proposals: [
      { refCode: 'P-0001', title: 'Thêm schema FAQ cho trang chủ', type: 'schema', site: 'example.vn', workflow: 'WF06', severity: 'medium', status: 'Đã duyệt', approvedBy: 'ceo@example.vn', createdAt: `${period.month}-08T02:00:00.000Z`, decidedAt: `${period.month}-09T02:00:00.000Z`, decisionNote: null },
      { refCode: 'P-0002', title: 'Tối ưu tiêu đề trang liên hệ', type: 'technical_fix', site: 'example.vn', workflow: 'WF01', severity: 'high', status: 'Chờ duyệt', approvedBy: null, createdAt: `${period.month}-09T02:00:00.000Z`, decidedAt: null, decisionNote: null },
    ],
    approvals: [
      { at: `${period.month}-09T02:00:00.000Z`, action: 'Đã duyệt', title: 'Thêm schema FAQ cho trang chủ', actor: 'ceo@example.vn', approvedBy: 'ceo@example.vn', note: null, refCode: 'P-0001' },
    ],
  };
}

export function simulatedSnapshot(month = '2026-11'): MonthlySnapshot {
  const period = parseMonth(month)!;
  const previous = simulatedMonth(previousMonth(period).month, 0.8);
  return buildSnapshot({
    customer: { id: '5', name: 'Công ty Mẫu <Test> & Bạn', domain: 'example.vn', accountManager: null },
    period,
    current: simulatedMonth(month),
    previous,
  });
}

export function emptySnapshot(month = '2026-11'): MonthlySnapshot {
  const period = parseMonth(month)!;
  const empty: MonthData = {
    cwv: [], gscDaily: [], gscWindows: [], gscQueries: [], gscPages: [], issues: [],
    technicalAudit: null, geoAudit: null, geo: [], proposals: [], approvals: [],
  };
  return buildSnapshot({ customer: { id: '5', name: 'Khách trống', domain: null, accountManager: null }, period, current: empty, previous: null });
}

export function simulatedSections(): NarrativeSections {
  const snapshot = simulatedSnapshot();
  const clicks = snapshot.kpis['7'];
  return {
    summary_lines: [
      `Tháng này website nhận ${clicks} lượt nhấp từ Google.`,
      'Tốc độ các trang chính ở mức khá, trang sản phẩm cần cải thiện.',
    ],
    cwv_comments: ['Trang sản phẩm tải chậm hơn các trang còn lại, cần tối ưu hình ảnh.'],
    kpi_targets: [{ kpi_no: 7, target: 5000 }, { kpi_no: 13, target: 85 }],
    plan: [
      { task: 'Tối ưu hình ảnh trang sản phẩm', kpi_affected: 'Điểm Performance', target: 'Tăng điểm tốc độ', owner: 'PTT', due_date: '2026-12-15', priority: 'P1', status: 'Chưa bắt đầu', note: '' },
    ],
    client_support: ['Cung cấp ảnh sản phẩm chất lượng cao.'],
    pdf: {
      done: ['Kiểm tra kỹ thuật toàn bộ website.', 'Sửa một lỗi tốc độ trên trang sản phẩm.', 'Theo dõi thương hiệu trên các công cụ AI.'],
      next: ['Sửa tiêu đề trang liên hệ.', 'Thêm nội dung hỏi đáp cho trang chủ.', 'Tăng tốc trang sản phẩm.'],
      conclusions: {
        gsc: 'Lượng khách đến từ Google tăng đều trong tháng.',
        cwv: 'Trang sản phẩm là trang chậm nhất và cần được ưu tiên.',
        issues: 'Phần lớn vấn đề còn lại là nhỏ và đang được xử lý.',
        geo: 'Thương hiệu được nhắc đến trong khoảng một nửa số lần kiểm tra.',
      },
    },
  };
}
