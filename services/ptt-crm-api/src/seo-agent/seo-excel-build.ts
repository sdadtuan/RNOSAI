import ExcelJS from 'exceljs';

const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4A5D3A' } };
const HEADER_FONT: Partial<ExcelJS.Font> = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Calibri' };

export const IMPORT_SHEETS = [
  'Hướng dẫn',
  'Danh_muc',
  'Khách hàng & Dự án',
  'Từ khoá gốc',
  'Đối thủ',
  'Thương hiệu & sameAs',
  'FAQ',
  'Từ khoá theo dõi',
  'Workflow & Ngân sách',
] as const;

export const EXPORT_SHEETS = [
  'Tổng hợp',
  'Đề xuất',
  'Cảnh báo',
  'Thứ hạng',
  'Cụm từ khoá',
  'Link nội bộ',
  'Lịch sử duyệt',
] as const;

export interface StyledTable {
  name: string;
  title: string;
  note: string;
  headers: string[];
  widths: number[];
  rows?: ExcelJS.CellValue[][];
  freeze?: boolean;
  filter?: boolean;
}

function paint(workbook: ExcelJS.Workbook, table: StyledTable): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(table.name);
  sheet.addRow([table.title]);
  sheet.addRow([table.note]);
  sheet.addRow([]);
  const header = sheet.addRow(table.headers);
  header.eachCell((cell) => {
    cell.fill = HEADER_FILL;
    cell.font = HEADER_FONT;
  });
  for (const row of table.rows ?? []) sheet.addRow(row);
  const width = Math.max(table.headers.length, 1);
  if (width > 1) {
    sheet.mergeCells(1, 1, 1, width);
    sheet.mergeCells(2, 1, 2, width);
  }
  table.widths.forEach((value, index) => { sheet.getColumn(index + 1).width = value; });
  if (table.freeze !== false) {
    sheet.views = [{ state: 'frozen', ySplit: 4, topLeftCell: 'A5', activeCell: 'A5' }];
  }
  if (table.filter !== false) {
    const last = Math.max(sheet.rowCount, 5);
    sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: last, column: width } };
  }
  return sheet;
}

const OFFICIAL_NOTE = 'DỮ LIỆU MẪU – dòng “ví dụ” chỉ minh hoạ';

export function buildOfficialImportWorkbook(): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  const guide = workbook.addWorksheet('Hướng dẫn');
  guide.getColumn(1).width = 4;
  guide.getColumn(2).width = 30;
  guide.getColumn(3).width = 95;
  guide.getCell('B2').value = 'MẪU ĐẦU VÀO TRIỂN KHAI SEO/GEO – AI Agent SEO/GEO (n8n) + CRM PTT';
  guide.getCell('B3').value = 'DỮ LIỆU MẪU – các dòng ghi “ví dụ” chỉ để minh hoạ, xoá trước khi dùng thật. Không nhập mật khẩu, API key hay thông tin bí mật vào file này.';
  guide.getCell('B5').value = 'Bước / Tab';
  guide.getCell('C5').value = 'Nội dung';
  guide.getCell('B10').value = '5. Kích hoạt thủ công';
  guide.getCell('C10').value = 'Các workflow n8n vẫn ở trạng thái TẮT sau khi gửi. Anh thêm credential, chạy thử rồi tự kích hoạt.';

  const lists = workbook.addWorksheet('Danh_muc');
  lists.addRow(['ngon_ngu', 'thi_truong', 'nguon_tu_khoa', 'co_khong', 'org_type', 'thiet_bi', 'bat_tat', 'loai_du_an']);
  lists.addRow(['vi', 'VN', 'manual', 'TRUE', 'Organization', 'desktop', 'Bật', 'seo']);
  lists.addRow(['en', '', 'sheet', 'FALSE', 'ProfessionalService', 'mobile', 'Tắt', 'pseo']);
  lists.addRow(['', '', 'gsc-export', '', 'LocalBusiness', '', '', 'seo-geo']);
  lists.addRow(['', '', '', '', 'OnlineStore']);
  for (let index = 1; index <= 8; index += 1) lists.getColumn(index).width = 20;

  paint(workbook, {
    name: 'Khách hàng & Dự án',
    title: 'Khách hàng & Dự án',
    note: OFFICIAL_NOTE,
    headers: ['client_id', 'khach_hang_crm', 'customer_id (CRM)', 'du_an', 'project_id (seo_projects)', 'loai_du_an', 'domain', 'base_url', 'sitemap_url', 'gsc_property', 'industry', 'ngon_ngu', 'thi_truong', 'nguoi_duyet', 'kenh_nhan', 'ghi_chu'],
    widths: [12, 22, 12, 26, 12, 11, 18, 26, 32, 26, 24, 10, 11, 18, 16, 10],
    rows: [['ptt', 'PTT (nội bộ)', '(ID mẫu)', 'pttstore.com – pSEO', '(ID mẫu)', 'pseo', 'pttstore.com', 'https://pttstore.com', 'https://pttstore.com/sitemap.xml', 'sc-domain:pttstore.com', 'Thiết kế website theo ngành', 'vi', 'VN', 'Admin / Manager', 'CRM – SEO Agent', 'ví dụ']],
  });
  paint(workbook, {
    name: 'Từ khoá gốc',
    title: 'Từ khoá gốc (seed_keywords)',
    note: 'DỮ LIỆU MẪU – dùng cho WF12 gom cụm từ khoá / lộ trình pSEO',
    headers: ['client_id', 'du_an', 'industry', 'keyword', 'source', 'active', 'ghi_chu'],
    widths: [12, 26, 16, 36, 14, 10, 10],
    rows: [['ptt', 'pttstore.com – pSEO', 'spa', 'thiết kế website spa', 'sheet', 'TRUE', 'ví dụ']],
  });
  paint(workbook, {
    name: 'Đối thủ',
    title: 'Đối thủ',
    note: 'DỮ LIỆU MẪU – lưu vào sites.competitors, dùng cho GEO share of voice',
    headers: ['client_id', 'du_an', 'ten_doi_thu', 'domain', 'ten_khac (aliases)', 'ghi_chu'],
    widths: [12, 26, 24, 24, 28, 10],
    rows: [['ptt', 'pttstore.com – pSEO', 'Đối thủ mẫu 1', 'mau-1.vn', '', 'ví dụ']],
  });
  paint(workbook, {
    name: 'Thương hiệu & sameAs',
    title: 'Thương hiệu & sameAs (entity_profiles)',
    note: 'DỮ LIỆU MẪU – chỉ nhập hồ sơ chính thức thật; chỗ giữ chỗ <...> phải thay bằng link thật',
    headers: ['client_id', 'du_an', 'org_type', 'legal_name', 'ten_thuong_hieu', 'alternate_names', 'logo_url', 'website', 'loai_ho_so_sameAs', 'same_as (URL hồ sơ chính thức)', 'address_country', 'ghi_chu'],
    widths: [12, 26, 20, 30, 22, 24, 30, 24, 24, 40, 10, 10],
    rows: [['ptt', 'pttads.vn – SEO/GEO', 'Organization', 'CÔNG TY TNHH GIẢI PHÁP QUẢNG CÁO PTT', 'PTT Advertising Solutions', 'PTT', 'https://pttads.vn/logo.png', 'https://pttads.vn', 'Facebook', '<link Facebook chính thức>', 'VN', 'ví dụ']],
  });
  paint(workbook, {
    name: 'FAQ',
    title: 'FAQ thương hiệu (entity_profiles.faq)',
    note: 'DỮ LIỆU MẪU – câu trả lời phải hiển thị y hệt trên trang thì schema FAQPage mới hợp lệ',
    headers: ['client_id', 'du_an', 'cau_hoi', 'cau_tra_loi', 'faq_page_url', 'hien_thi_tren_trang', 'ghi_chu'],
    widths: [12, 26, 48, 60, 34, 12, 10],
    rows: [['ptt', 'pttads.vn – SEO/GEO', 'PTT cung cấp những dịch vụ gì?', '(Điền câu trả lời đúng như trên trang)', 'https://pttads.vn/dich-vu', 'TRUE', 'ví dụ']],
  });
  paint(workbook, {
    name: 'Từ khoá theo dõi',
    title: 'Từ khoá theo dõi thứ hạng (rank_tracked_keywords)',
    note: 'DỮ LIỆU MẪU – WF15 theo dõi qua DataForSEO · location_code 2704 = Việt Nam',
    headers: ['client_id', 'du_an', 'keyword', 'target_url', 'location_code', 'language_code', 'device', 'depth', 'priority', 'active', 'ghi_chu'],
    widths: [12, 26, 34, 38, 12, 12, 11, 9, 9, 9, 10],
    rows: [['ptt', 'pttstore.com – pSEO', 'thiết kế website spa', 'https://pttstore.com/dich-vu/thiet-ke-website-spa', 2704, 'vi', 'mobile', 30, 1, 'TRUE', 'ví dụ']],
  });
  const flows = paint(workbook, {
    name: 'Workflow & Ngân sách',
    title: 'Workflow & Ngân sách',
    note: 'DỮ LIỆU MẪU – workflow tạo ở trạng thái TẮT, kích hoạt thủ công sau khi thêm credential',
    headers: ['workflow', 'ten_workflow', 'nhom', 'bat_tat', 'tan_suat', 'ghi_chu'],
    widths: [10, 38, 22, 10, 18, 40],
    rows: [
      ['WF01', 'Crawl & audit kỹ thuật', 'Thu thập & audit', 'Bật', 'Hằng ngày', 'ví dụ'],
      ['WF02', 'Core Web Vitals / PageSpeed', 'Thu thập & audit', 'Bật', 'Hằng tuần', 'ví dụ'],
      ['WF03', 'Theo dõi Google Search Console', 'Theo dõi & GEO', 'Bật', 'Hằng ngày', 'ví dụ'],
      ['WF04', 'Cảnh báo biến động', 'Theo dõi & GEO', 'Bật', 'Hằng ngày', 'ví dụ'],
      ['WF05', 'Theo dõi GEO trên AI', 'Theo dõi & GEO', 'Bật', 'Hằng tuần', 'ví dụ'],
      ['WF06', 'Audit GEO / thực thể', 'Thu thập & audit', 'Bật', 'Hằng tuần', 'ví dụ'],
      ['WF07', 'Trợ lý hỏi đáp', 'Báo cáo & điều phối', 'Bật', 'Khi cần', 'ví dụ'],
      ['WF08', 'Báo cáo tuần', 'Báo cáo & điều phối', 'Bật', 'Hằng tuần', 'ví dụ'],
      ['WF09', 'Chốt ngân sách AI', 'Báo cáo & điều phối', 'Bật', 'Mỗi lần gọi API', 'ví dụ'],
      ['WF10', 'Cổng duyệt (qua CRM)', 'Báo cáo & điều phối', 'Bật', 'Mỗi 15 phút', 'ví dụ'],
      ['WF11', 'Brief & bản nháp nội dung', 'Nội dung & tối ưu', 'Bật', 'Khi cần', 'ví dụ'],
      ['WF12', 'Nghiên cứu & gom cụm từ khoá', 'Nội dung & tối ưu', 'Bật', 'Hằng tuần', 'ví dụ'],
      ['WF13', 'Sinh schema JSON-LD', 'Nội dung & tối ưu', 'Bật', 'Khi cần', 'ví dụ'],
      ['WF14', 'Đề xuất link nội bộ', 'Nội dung & tối ưu', 'Bật', 'Hằng tuần', 'ví dụ'],
      ['WF15', 'Theo dõi thứ hạng (DataForSEO)', 'Theo dõi & GEO', 'Bật', 'Hằng tuần', 'ví dụ'],
    ],
  });
  flows.getCell('A22').value = 'Ngân sách (budget_caps)';
  flows.getCell('A23').value = 'provider';
  flows.getCell('B23').value = 'daily_cap_usd';
  flows.getCell('C23').value = 'enabled';
  flows.getCell('D23').value = 'ghi_chu';
  flows.getCell('A24').value = 'ALL';
  flows.getCell('B24').value = 2;
  flows.getCell('C24').value = 'TRUE';
  flows.getCell('D24').value = 'Trần tổng AI mỗi ngày – ví dụ';
  flows.getCell('A25').value = 'openai';
  flows.getCell('B25').value = 1.5;
  flows.getCell('C25').value = 'TRUE';
  flows.getCell('D25').value = 'ví dụ';
  return workbook;
}

/** Downloadable template: code numbering, CEO / MKL, CRM instead of n8n. */
export async function buildImportTemplate(): Promise<Buffer> {
  const workbook = buildOfficialImportWorkbook();
  const guide = workbook.getWorksheet('Hướng dẫn');
  if (guide) {
    guide.getCell('B2').value = 'MẪU ĐẦU VÀO TRIỂN KHAI SEO/GEO – AI Agent SEO/GEO + CRM PTT';
    guide.getCell('C10').value = 'Các workflow trong CRM vẫn ở trạng thái TẮT (nháp) sau khi gửi. Người có quyền duyệt kích hoạt thủ công sau khi đã thêm khoá.';
  }
  const site = workbook.getWorksheet('Khách hàng & Dự án');
  site?.getCell('N5').value && (site.getCell('N5').value = 'CEO / MKL');
  const flows = workbook.getWorksheet('Workflow & Ngân sách');
  if (flows) {
    flows.getCell('B7').value = 'Audit on-page bằng LLM';
    flows.getCell('B8').value = 'Google Search Console + cảnh báo biến động';
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export interface ExportTables {
  customerName: string;
  projects: string;
  from: string;
  to: string;
  exportedAt: string;
  source: string;
  weekPrev: number;
  weekCurrent: number;
  proposals: Array<Record<string, string>>;
  alerts: Array<Record<string, string>>;
  ranks: Array<Record<string, string | number>>;
  clusters: Array<Record<string, string>>;
  links: Array<Record<string, string>>;
  history: Array<Record<string, string>>;
  weekly: Array<Record<string, string>>;
  summaryMetrics: Array<{ label: string; value: string; delta: string }>;
  includeHistory: boolean;
  includeChart: boolean;
}

function fill(sheet: ExcelJS.Worksheet, headers: string[], rows: Array<Record<string, ExcelJS.CellValue>>): void {
  rows.forEach((row, index) => {
    const excelRow = sheet.getRow(5 + index);
    headers.forEach((header, column) => {
      const value = row[header];
      excelRow.getCell(column + 1).value = value == null || value === '' ? null : value as ExcelJS.CellValue;
    });
    excelRow.commit();
  });
  const last = Math.max(5, 4 + rows.length);
  sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: last, column: headers.length } };
}

export async function buildSeoExport(tables: ExportTables): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const note = `Khách hàng: ${tables.customerName} · Dự án: ${tables.projects || '—'} · ${tables.from} – ${tables.to}`;
  const summary = workbook.addWorksheet('Tổng hợp');
  summary.mergeCells('A1:H1');
  summary.mergeCells('A2:H2');
  summary.getCell('A1').value = 'SEO Agent – Báo cáo xuất từ CRM';
  summary.getCell('A2').value = note;
  summary.getCell('A5').value = 'Khách hàng';
  summary.getCell('B5').value = tables.customerName;
  summary.getCell('A6').value = 'Dự án';
  summary.getCell('B6').value = tables.projects || '—';
  summary.getCell('A7').value = 'Khoảng ngày';
  summary.getCell('B7').value = `${tables.from} – ${tables.to}`;
  summary.getCell('A8').value = 'Xuất lúc';
  summary.getCell('B8').value = tables.exportedAt;
  summary.getCell('A9').value = 'Nguồn';
  summary.getCell('B9').value = tables.source;
  summary.getCell('E10').value = 'Đề xuất theo trạng thái';
  summary.getCell('A11').value = 'Chỉ số';
  summary.getCell('B11').value = 'Giá trị';
  summary.getCell('C11').value = 'So với kỳ trước';
  summary.getCell('E11').value = 'Trạng thái';
  summary.getCell('F11').value = 'Số lượng';
  tables.summaryMetrics.forEach((metric, index) => {
    const row = 12 + index;
    summary.getCell(`A${row}`).value = metric.label;
    summary.getCell(`B${row}`).value = metric.value;
    summary.getCell(`C${row}`).value = metric.delta;
  });
  if (tables.includeChart) {
    summary.getCell('E17').value = 'Lượt click theo tuần';
    summary.getCell('E18').value = 'Tuần';
    summary.getCell('F18').value = 'Lượt click';
  }
  summary.views = [{ state: 'frozen', ySplit: 4, topLeftCell: 'A5' }];
  summary.getColumn(1).width = 26;
  summary.getColumn(2).width = 16;

  const proposalHeaders = ['client_id', 'khach_hang', 'du_an', 'external_ref', 'workflow', 'loai', 'site', 'tieu_de', 'muc_do', 'trang_thai', 'tao_luc', 'het_han', 'nguoi_quyet_dinh', 'ghi_chu_mau'];
  const proposals = paint(workbook, {
    name: 'Đề xuất',
    title: 'Đề xuất cần duyệt (seo_agent_items · type = proposal)',
    note,
    headers: proposalHeaders,
    widths: [10, 16, 24, 18, 9, 18, 14, 48, 13, 12, 16, 16, 16, 10],
    rows: [],
  });
  fill(proposals, proposalHeaders, tables.proposals);

  const alertHeaders = ['client_id', 'khach_hang', 'du_an', 'external_ref', 'workflow', 'site', 'noi_dung', 'muc_do', 'trang_thai', 'tao_luc', 'ghi_chu_mau'];
  const alerts = paint(workbook, {
    name: 'Cảnh báo',
    title: 'Cảnh báo (seo_agent_items · type = alert)',
    note,
    headers: alertHeaders,
    widths: [10, 16, 24, 16, 9, 14, 52, 13, 12, 16, 10],
    rows: [],
  });
  fill(alerts, alertHeaders, tables.alerts);

  const prev = `vi_tri_tuan_${tables.weekPrev}`;
  const current = `vi_tri_tuan_${tables.weekCurrent}`;
  const rankHeaders = ['client_id', 'khach_hang', 'du_an', 'tu_khoa', 'url_muc_tieu', 'thiet_bi', prev, current, 'thay_doi', 'nhom_top', 'ngay_do', 'ghi_chu_mau'];
  const ranks = paint(workbook, {
    name: 'Thứ hạng',
    title: 'Thứ hạng từ khoá theo dõi (WF15 · Google Việt Nam)',
    note,
    headers: rankHeaders,
    widths: [10, 16, 24, 32, 36, 10, 11, 11, 10, 13, 12, 10],
    rows: [],
  });
  tables.ranks.forEach((row, index) => {
    const excelRow = ranks.getRow(5 + index);
    rankHeaders.forEach((header, column) => {
      if (header === 'thay_doi') excelRow.getCell(column + 1).value = { formula: `G${5 + index}-H${5 + index}` };
      else excelRow.getCell(column + 1).value = (row[header] ?? '') as ExcelJS.CellValue;
    });
  });

  const clusterHeaders = ['client_id', 'khach_hang', 'du_an', 'cluster_key', 'ten_cum', 'tu_khoa_chinh', 'y_dinh', 'so_tu_khoa', 'tong_luot_tim', 'trang_dich_de_xuat', 'hanh_dong', 'trang_thai', 'ghi_chu_mau'];
  const clusters = paint(workbook, {
    name: 'Cụm từ khoá',
    title: 'Cụm từ khoá (WF12 · keyword_clusters)',
    note,
    headers: clusterHeaders,
    widths: [10, 16, 24, 16, 30, 30, 15, 10, 12, 36, 12, 12, 10],
    rows: [],
  });
  fill(clusters, clusterHeaders, tables.clusters);

  const linkHeaders = ['client_id', 'khach_hang', 'du_an', 'trang_mo_coi (dich)', 'trang_nguon_de_xuat', 'anchor_text', 'do_lien_quan', 'chon_duyet', 'trang_thai', 'ghi_chu_mau'];
  const links = paint(workbook, {
    name: 'Link nội bộ',
    title: 'Đề xuất link nội bộ (WF14 · internal_link_suggestions)',
    note,
    headers: linkHeaders,
    widths: [10, 16, 24, 40, 36, 30, 11, 10, 14, 10],
    rows: [],
  });
  fill(links, linkHeaders, tables.links);

  const historyHeaders = ['client_id', 'khach_hang', 'du_an', 'external_ref', 'su_kien', 'nguoi_thuc_hien', 'thoi_gian', 'ghi_chu_quyet_dinh', 'ghi_chu_mau'];
  const history = paint(workbook, {
    name: 'Lịch sử duyệt',
    title: 'Lịch sử duyệt (seo_agent_item_events)',
    note,
    headers: historyHeaders,
    widths: [10, 16, 24, 18, 14, 22, 17, 44, 10],
    rows: [],
  });
  fill(history, historyHeaders, tables.includeHistory ? tables.history : []);

  const weeklyHeaders = ['client_id', 'khach_hang', 'du_an', 'tuan', 'tu_ngay', 'den_ngay', 'luot_click', 'luot_hien_thi', 'ctr', 'vi_tri_trung_binh', 'geo_share_of_voice', 'de_xuat_da_duyet', 'de_xuat_tong', 'trang_thai_bao_cao', 'external_ref'];
  const weekly = paint(workbook, {
    name: 'Báo cáo tuần',
    title: 'Báo cáo tuần (WF08)',
    note,
    headers: weeklyHeaders,
    widths: [10, 16, 24, 12, 12, 12, 12, 14, 10, 16, 18, 16, 14, 18, 16],
    rows: [],
  });
  fill(weekly, weeklyHeaders, tables.weekly);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function officialImportBuffer(): Promise<Buffer> {
  return Buffer.from(await buildOfficialImportWorkbook().xlsx.writeBuffer());
}

export async function officialExportBuffer(): Promise<Buffer> {
  return buildSeoExport({
    customerName: 'PTT (nội bộ)',
    projects: 'pttstore.com – pSEO; pttads.vn – SEO/GEO',
    from: '06/12/2026',
    to: '13/12/2026',
    exportedAt: '13/12/2026 (giờ UTC+7)',
    source: 'CRM › SEO Agent',
    weekPrev: 49,
    weekCurrent: 50,
    proposals: [],
    alerts: [],
    ranks: [],
    clusters: [],
    links: [],
    history: [],
    weekly: [],
    summaryMetrics: [],
    includeHistory: true,
    includeChart: true,
  });
}
