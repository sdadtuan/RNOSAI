import ExcelJS from 'exceljs';
import { parseSeoImport } from './seo-excel-import';

async function workbook(): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const site = book.addWorksheet('Khách hàng & Dự án');
  site.addRow(['Khách hàng & Dự án']);
  site.addRow(['note']);
  site.addRow([]);
  site.addRow(['client_id', 'khach_hang_crm', 'customer_id (CRM)', 'du_an', 'project_id (seo_projects)', 'domain', 'base_url', 'ghi_chu', 'nguoi_duyet']);
  site.addRow(['ptt', 'PTT', '42', 'pttstore.com – pSEO', '(dự án mới)', 'pttstore.com', 'https://pttstore.com', 'ví dụ', 'Admin / Manager']);
  site.addRow(['ptt', 'PTT', '42', 'pttstore.com – pSEO', '(dự án mới)', 'pttstore.com', 'https://pttstore.com', '', 'CEO / MKL']);
  site.addRow(['ads', 'PTT', '42', 'pttads.vn – SEO/GEO', '(dự án mới)', 'pttads.vn', 'https://pttads.vn', '', '']);
  const seeds = book.addWorksheet('Từ khoá gốc');
  seeds.addRow(['t']);
  seeds.addRow(['n']);
  seeds.addRow([]);
  seeds.addRow(['client_id', 'du_an', 'keyword', 'source', 'active', 'ghi_chu']);
  seeds.addRow(['ptt', 'pttstore.com – pSEO', 'thiết kế website spa', 'sheet', 'TRUE', '']);
  seeds.addRow(['ads', 'pttads.vn – SEO/GEO', 'quảng cáo spa', 'manual', 'TRUE', '']);
  book.addWorksheet('Đối thủ').addRow(['client_id', 'du_an', 'ten_doi_thu', 'domain', 'ghi_chu']);
  book.addWorksheet('Thương hiệu & sameAs').addRow(['client_id', 'du_an', 'legal_name', 'ghi_chu']);
  book.addWorksheet('FAQ').addRow(['client_id', 'du_an', 'cau_hoi', 'cau_tra_loi', 'hien_thi_tren_trang', 'ghi_chu']);
  book.addWorksheet('Từ khoá theo dõi').addRow(['client_id', 'du_an', 'keyword', 'device', 'depth', 'ghi_chu']);
  const flows = book.addWorksheet('Workflow & Ngân sách');
  flows.addRow(['Workflow & Ngân sách']);
  flows.addRow(['note']);
  flows.addRow([]);
  flows.addRow(['workflow', 'ten_workflow', 'nhom', 'bat_tat', 'tan_suat', 'ghi_chu']);
  flows.addRow(['WF03', 'Audit on-page', 'audit', 'Bật', 'Hằng tuần', '']);
  flows.addRow(['WF07', 'Trợ lý', 'báo cáo', 'Bật', '', '']);
  flows.addRow([]);
  flows.addRow(['Ngân sách (budget_caps)']);
  flows.addRow(['provider', 'daily_cap_usd', 'enabled', 'ghi_chu']);
  flows.addRow(['openai', '1.5', 'TRUE', '']);
  flows.addRow(['gemini', '', 'TRUE', '']);
  return Buffer.from(await book.xlsx.writeBuffer());
}

describe('multi-site SEO import', () => {
  it('keeps sites apart, skips example rows, and does not read the budget table as workflows', async () => {
    const parsed = await parseSeoImport(await workbook());
    expect(parsed.errors).toEqual([]);
    expect(parsed.bundles).toHaveLength(2);
    expect(parsed.bundles[0].seeds.map((row) => row.keyword)).toEqual(['thiết kế website spa']);
    expect(parsed.bundles[1].seeds.map((row) => row.keyword)).toEqual(['quảng cáo spa']);
    expect(parsed.bundles[0].workflows).toEqual(['WF03']);
    expect(parsed.bundles[0].workflows).not.toContain('WF07');
    expect(parsed.bundles[0].caps).toEqual([{ provider: 'openai', dailyCapUsd: 1.5, enabled: true }]);
    expect(parsed.summary.example_rows).toBeGreaterThan(0);
    expect(parsed.warnings.some((warning) => warning.message.includes('WF07'))).toBe(true);
  });

  it('names a missing secondary sheet instead of returning an empty import', async () => {
    const book = new ExcelJS.Workbook();
    for (const name of ['Khách hàng & Dự án', 'Từ khoá gốc', 'Đối thủ', 'Thương hiệu & sameAs', 'Câu hỏi thường gặp', 'Từ khoá theo dõi', 'Workflow & Ngân sách']) {
      const sheet = book.addWorksheet(name);
      sheet.addRow(['client_id', 'du_an', 'domain', 'keyword', 'ten_doi_thu', 'legal_name', 'cau_hoi', 'workflow', 'provider']);
    }
    const parsed = await parseSeoImport(Buffer.from(await book.xlsx.writeBuffer()));
    expect(parsed.bundles).toEqual([]);
    expect(parsed.errors.some((error) => error.sheet === 'FAQ' && error.message.includes('Thiếu sheet "FAQ"'))).toBe(true);
  });

  it('rejects a workbook that does not contain the customer sheet', async () => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet('Sai tên');
    const parsed = await parseSeoImport(Buffer.from(await book.xlsx.writeBuffer()));
    expect(parsed.errors[0]?.message).toContain('Khách hàng & Dự án');
    expect(parsed.bundles).toEqual([]);
  });
});
