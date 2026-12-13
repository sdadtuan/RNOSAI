import ExcelJS from 'exceljs';
import { parseSeoImport } from './seo-excel-import';

export interface ImportError {
  sheet: string;
  row: number;
  field: string;
  message: string;
}

export interface SeoImportBundle {
  customerId: string;
  customerName: string;
  clientId: string | null;
  projectId: string | null;
  projectName: string;
  domain: string;
  baseUrl: string;
  sitemapUrl: string | null;
  gscProperty: string | null;
  industry: string | null;
  urlPattern?: string | null;
  language: string;
  market: string;
  competitors: Array<{ name: string; domain: string; aliases: string[] }>;
  seeds: Array<{ industry: string | null; keyword: string; source: string; active: boolean }>;
  brandNames: string[];
  entity: {
    orgType: string;
    legalName: string;
    alternateNames: string[];
    logoUrl: string | null;
    sameAs: string[];
    addressCountry: string;
    faq: Array<{ q: string; a: string }>;
    faqPageUrl: string | null;
  };
  tracked: Array<{
    keyword: string;
    targetUrl: string | null;
    locationCode: number;
    languageCode: string;
    device: 'desktop' | 'mobile';
    depth: number;
    priority: number;
    active: boolean;
  }>;
  prompts: Array<{ industry: string | null; intent: string | null; promptText: string; priority: number }>;
  workflows: string[];
  caps?: Array<{ provider: string; dailyCapUsd: number; enabled: boolean }>;
  projectKind?: string | null;
  /** SERIAL id from seo_aeo.seo_projects. Not the spend-scope project_id UUID. */
  seoProjectId?: string | null;
  channel?: 'crm' | 'pdf' | null;
  instantiateWorkflows?: boolean;
  aiDailyCapUsd?: number | null;
  dataforseoDailyCapUsd?: number | null;
}

export async function parseSeoWorkbook(buffer: Buffer): Promise<{ errors: ImportError[]; bundle: SeoImportBundle | null }> {
  const parsed = await parseSeoImport(buffer);
  if (parsed.errors.length || !parsed.bundles[0]) return { errors: parsed.errors, bundle: null };
  return { errors: [], bundle: parsed.bundles[0] };
}

export async function buildImportTemplate(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const site = workbook.addWorksheet('Khách hàng & Dự án');
  site.addRow(['Khách hàng & Dự án']);
  site.addRow(['Điền một dòng cho một website. Không nhập API key.']);
  site.addRow(['client_id', 'khach_hang_crm', 'customer_id (CRM)', 'du_an', 'project_id (seo_projects)', 'domain', 'base_url', 'sitemap_url', 'gsc_property', 'industry', 'ngon_ngu', 'thi_truong']);
  const seeds = workbook.addWorksheet('Từ khoá gốc');
  seeds.addRow(['Từ khoá gốc']);
  seeds.addRow(['Mỗi dòng một từ khoá']);
  seeds.addRow(['client_id', 'du_an', 'industry', 'keyword', 'source', 'active', 'ghi_chu']);
  const rivals = workbook.addWorksheet('Đối thủ');
  rivals.addRow(['Đối thủ']);
  rivals.addRow(['']);
  rivals.addRow(['client_id', 'du_an', 'ten_doi_thu', 'domain', 'ten_khac (aliases)', 'ghi_chu']);
  const brand = workbook.addWorksheet('Thương hiệu & sameAs');
  brand.addRow(['Thương hiệu & sameAs']);
  brand.addRow(['']);
  brand.addRow(['client_id', 'du_an', 'org_type', 'legal_name', 'ten_thuong_hieu', 'alternate_names', 'logo_url', 'same_as (URL hồ sơ chính thức)', 'address_country']);
  const faq = workbook.addWorksheet('FAQ');
  faq.addRow(['FAQ']);
  faq.addRow(['']);
  faq.addRow(['client_id', 'du_an', 'cau_hoi', 'cau_tra_loi', 'faq_page_url', 'hien_thi_tren_trang', 'ghi_chu']);
  const tracked = workbook.addWorksheet('Từ khoá theo dõi');
  tracked.addRow(['Từ khoá theo dõi']);
  tracked.addRow(['location_code 2704 = Việt Nam']);
  tracked.addRow(['client_id', 'du_an', 'keyword', 'target_url', 'location_code', 'language_code', 'device', 'depth', 'priority', 'active']);
  const prompts = workbook.addWorksheet('GEO prompts');
  prompts.addRow(['GEO prompts']);
  prompts.addRow(['']);
  prompts.addRow(['industry', 'intent', 'prompt_text', 'priority']);
  const flows = workbook.addWorksheet('Workflow & Ngân sách');
  flows.addRow(['Workflow']);
  flows.addRow(['Bật nghĩa là tạo bản nháp, không kích hoạt']);
  flows.addRow(['workflow', 'ten_workflow', 'nhom', 'bat_tat', 'tan_suat', 'ghi_chu']);
  const out = await workbook.xlsx.writeBuffer();
  return Buffer.from(out);
}

export interface ExportTables {
  customerName: string;
  period: string;
  proposals: Array<Record<string, string>>;
  alerts: Array<Record<string, string>>;
  ranks: Array<Record<string, string>>;
  clusters: Array<Record<string, string>>;
  links: Array<Record<string, string>>;
  history: Array<Record<string, string>>;
  prompts?: Array<Record<string, string>>;
}

function addTable(sheet: ExcelJS.Worksheet, title: string, headers: string[], rows: Array<Record<string, string>>) {
  sheet.addRow([title]);
  sheet.addRow(['Xuất từ CRM. Duyệt không sửa website.']);
  sheet.addRow(headers);
  rows.forEach((row) => sheet.addRow(headers.map((header) => row[header] ?? '')));
}

export async function buildSeoExport(tables: ExportTables): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const summary = workbook.addWorksheet('Tổng hợp');
  summary.addRow(['SEO Agent – Báo cáo xuất từ CRM']);
  summary.addRow([tables.period]);
  summary.addRow(['Khách hàng', tables.customerName]);
  summary.addRow(['Đề xuất', String(tables.proposals.length)]);
  summary.addRow(['Cảnh báo', String(tables.alerts.length)]);
  addTable(workbook.addWorksheet('Đề xuất'), 'Đề xuất cần duyệt', ['client_id', 'khach_hang', 'du_an', 'external_ref', 'workflow', 'loai', 'site', 'tieu_de', 'muc_do', 'trang_thai', 'tao_luc', 'het_han'], tables.proposals);
  addTable(workbook.addWorksheet('Cảnh báo'), 'Cảnh báo', ['client_id', 'khach_hang', 'du_an', 'external_ref', 'workflow', 'site', 'noi_dung', 'muc_do', 'trang_thai', 'tao_luc'], tables.alerts);
  addTable(workbook.addWorksheet('Thứ hạng'), 'Thứ hạng', ['tu_khoa', 'url_muc_tieu', 'thiet_bi', 'vi_tri', 'ngay_do'], tables.ranks);
  addTable(workbook.addWorksheet('Cụm từ khoá'), 'Cụm từ khoá', ['cluster_key', 'ten_cum', 'tu_khoa_chinh', 'y_dinh', 'so_tu_khoa', 'trang_dich_de_xuat', 'hanh_dong', 'trang_thai'], tables.clusters);
  addTable(workbook.addWorksheet('Link nội bộ'), 'Link nội bộ', ['trang_mo_coi (dich)', 'trang_nguon_de_xuat', 'anchor_text', 'do_lien_quan', 'trang_thai'], tables.links);
  addTable(workbook.addWorksheet('Lịch sử duyệt'), 'Lịch sử duyệt', ['external_ref', 'su_kien', 'nguoi_thuc_hien', 'thoi_gian', 'ghi_chu_quyet_dinh'], tables.history);
  addTable(workbook.addWorksheet('GEO prompts'), 'GEO prompts', ['industry', 'intent', 'prompt_text', 'priority'], tables.prompts ?? []);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
