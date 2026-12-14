import ExcelJS from 'exceljs';
import { buildImportTemplate, buildSeoExport, IMPORT_SHEETS, officialImportBuffer } from './seo-excel-build';

/**
 * Allowed deviations of the downloadable import template versus the official fixture:
 * - Hướng dẫn B2 and C10 say CRM, and workflows stay draft until an approver turns them on.
 * - Khách hàng N5 nguoi_duyet sample is "CEO / MKL".
 * - Workflow B7/B8 use code numbering: WF03 on-page, WF04 GSC.
 * Everything else (sheet order, header row 4, freeze, autofilter, header fill) must match.
 */
const IMPORT_TEXT_PATCHES = new Set(['Hướng dẫn!B2', 'Hướng dẫn!C10', 'Khách hàng & Dự án!N5', 'Workflow & Ngân sách!B7', 'Workflow & Ngân sách!B8']);

async function load(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  return workbook;
}

function headerFill(sheet: ExcelJS.Worksheet): string {
  const cell = sheet.getRow(4).getCell(1);
  const fill = cell.fill as { fgColor?: { argb?: string } } | undefined;
  return fill?.fgColor?.argb ?? '';
}

describe('SEO excel conformance', () => {
  it('matches the official import template except the documented wording', async () => {
    const official = await load(await officialImportBuffer());
    const generated = await load(await buildImportTemplate());
    expect(generated.worksheets.map((sheet) => sheet.name)).toEqual([...IMPORT_SHEETS]);
    expect(official.worksheets.map((sheet) => sheet.name)).toEqual([...IMPORT_SHEETS]);
    for (const name of IMPORT_SHEETS) {
      if (name === 'Hướng dẫn' || name === 'Danh_muc') continue;
      const left = official.getWorksheet(name)!;
      const right = generated.getWorksheet(name)!;
      expect(right.getRow(4).values).toEqual(left.getRow(4).values);
      expect(right.views[0]?.state).toBe('frozen');
      expect((right.views[0] as { ySplit?: number } | undefined)?.ySplit).toBe(4);
      expect(right.autoFilter).toBeTruthy();
      expect(headerFill(right)).toBe('FF4A5D3A');
    }
    expect(generated.getWorksheet('Hướng dẫn')!.getCell('C10').value).toContain('CRM');
    expect(generated.getWorksheet('Khách hàng & Dự án')!.getCell('N5').value).toBe('CEO / MKL');
    expect(generated.getWorksheet('Workflow & Ngân sách')!.getCell('B7').value).toBe('Audit on-page bằng LLM');
    expect(generated.getWorksheet('Workflow & Ngân sách')!.getCell('B8').value).toBe('Google Search Console + cảnh báo biến động');
    expect(official.getWorksheet('Workflow & Ngân sách')!.getCell('B7').value).toBe('Theo dõi Google Search Console');
    expect(IMPORT_TEXT_PATCHES.size).toBe(5);
  });

  it('builds the export workbook with the contract columns and an extra weekly sheet', async () => {
    const buffer = await buildSeoExport({
      customerName: 'PTT (nội bộ)',
      projects: 'pttstore.com – pSEO',
      from: '06/12/2026',
      to: '13/12/2026',
      exportedAt: '13/12/2026 (giờ UTC+7)',
      source: 'CRM › SEO Agent',
      weekPrev: 49,
      weekCurrent: 50,
      proposals: [{ client_id: 'ptt', khach_hang: 'PTT (nội bộ)', du_an: 'pttstore', external_ref: 'schema:45', workflow: 'WF13', loai: 'Schema JSON-LD', site: 'pttads.vn', tieu_de: 'Schema', muc_do: 'Cảnh báo', trang_thai: 'Chờ duyệt', tao_luc: '13/12/2026 09:12', het_han: '15/12/2026 09:12', nguoi_quyet_dinh: '', ghi_chu_mau: '' }],
      alerts: [],
      ranks: [{ client_id: 'ptt', khach_hang: 'PTT', du_an: 'store', tu_khoa: 'spa', url_muc_tieu: '/a', thiet_bi: 'mobile', vi_tri_tuan_49: 12, vi_tri_tuan_50: 9, nhom_top: 'Top 4–10', ngay_do: '13/12/2026', ghi_chu_mau: '' }],
      clusters: [],
      links: [],
      history: [],
      weekly: [],
      summaryMetrics: [{ label: 'Đề xuất chờ duyệt', value: '—', delta: '—' }],
      includeHistory: false,
      includeChart: true,
    });
    const workbook = await load(buffer);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(['Tổng hợp', 'Đề xuất', 'Cảnh báo', 'Thứ hạng', 'Cụm từ khoá', 'Link nội bộ', 'Lịch sử duyệt', 'Báo cáo tuần']);
    expect(workbook.getWorksheet('GEO prompts')).toBeUndefined();
    const proposals = workbook.getWorksheet('Đề xuất')!;
    const headers = (proposals.getRow(4).values as ExcelJS.CellValue[]).slice(1).map(String);
    expect(headers).toContain('nguoi_quyet_dinh');
    expect(headers).toContain('ghi_chu_mau');
    expect(headerFill(proposals)).toBe('FF4A5D3A');
    expect((proposals.views[0] as { ySplit?: number }).ySplit).toBe(4);
    const ranks = workbook.getWorksheet('Thứ hạng')!;
    const rankHeaders = (ranks.getRow(4).values as ExcelJS.CellValue[]).slice(1).map(String);
    expect(rankHeaders).toEqual(expect.arrayContaining(['client_id', 'khach_hang', 'du_an', 'vi_tri_tuan_49', 'vi_tri_tuan_50', 'thay_doi', 'nhom_top']));
    expect(ranks.getRow(5).getCell(9).value).toMatchObject({ formula: 'G5-H5' });
    expect(workbook.getWorksheet('Tổng hợp')!.getCell('A5').value).toBe('Khách hàng');
    expect(workbook.getWorksheet('Báo cáo tuần')!.getRow(4).getCell(4).value).toBe('tuan');
  });
});
