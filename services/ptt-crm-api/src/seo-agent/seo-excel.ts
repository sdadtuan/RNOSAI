import ExcelJS from 'exceljs';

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
  /** crm or pdf. Email is not stored. Approver text in the workbook is ignored. */
  channel?: 'crm' | 'pdf' | null;
  instantiateWorkflows?: boolean;
  aiDailyCapUsd?: number | null;
  dataforseoDailyCapUsd?: number | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function cellText(value: ExcelJS.CellValue): string {
  if (value == null) return '';
  if (typeof value === 'object' && 'text' in value && value.text) return String(value.text).trim();
  if (typeof value === 'object' && 'richText' in value && Array.isArray(value.richText)) {
    return value.richText.map((part) => part.text).join('').trim();
  }
  return String(value).trim();
}

function sheetRows(workbook: ExcelJS.Workbook, name: string): { headers: string[]; rows: Array<{ row: number; values: Record<string, string> }> } | null {
  const sheet = workbook.getWorksheet(name);
  if (!sheet) return null;
  let headerRow = 0;
  const headers: string[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (headerRow) return;
    const values = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
    if (values.some((value) => ['domain', 'keyword', 'workflow', 'cau_hoi', 'ten_doi_thu', 'prompt_text', 'legal_name'].includes(value))) {
      headerRow = rowNumber;
      headers.push(...values);
    }
  });
  if (!headerRow) return { headers: [], rows: [] };
  const rows: Array<{ row: number; values: Record<string, string> }> = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber <= headerRow) return;
    const raw = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
    if (raw.every((value) => !value)) return;
    const values: Record<string, string> = {};
    headers.forEach((header, index) => { if (header) values[header] = raw[index] ?? ''; });
    const blob = Object.values(values).join(' ').toLowerCase();
    if (blob.includes('ví dụ') || blob.includes('vi du')) return;
    rows.push({ row: rowNumber, values });
  });
  return { headers, rows };
}

function readReceiveChannel(raw: string): 'crm' | 'pdf' | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value.includes('email') || value.includes('mail')) return null;
  if (value.includes('pdf')) return 'pdf';
  return 'crm';
}

function isUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function parseSeoWorkbook(buffer: Buffer): Promise<{ errors: ImportError[]; bundle: SeoImportBundle | null }> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const errors: ImportError[] = [];
  const siteSheet = sheetRows(workbook, 'Khách hàng & Dự án');
  if (!siteSheet) errors.push({ sheet: 'Khách hàng & Dự án', row: 0, field: 'sheet', message: 'Thiếu sheet Khách hàng & Dự án' });
  const site = siteSheet?.rows[0]?.values ?? {};
  const siteRow = siteSheet?.rows[0]?.row ?? 4;
  const customerId = site['customer_id (CRM)'] || site.customer_id || '';
  if (siteSheet && !/^\d+$/.test(customerId)) {
    errors.push({ sheet: 'Khách hàng & Dự án', row: siteRow, field: 'customer_id (CRM)', message: 'customer_id phải là số CRM' });
  }
  const domain = (site.domain || '').replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
  if (siteSheet && !domain) errors.push({ sheet: 'Khách hàng & Dự án', row: siteRow, field: 'domain', message: 'Thiếu domain' });
  if (siteSheet && domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
    errors.push({ sheet: 'Khách hàng & Dự án', row: siteRow, field: 'domain', message: 'Domain không hợp lệ' });
  }
  const baseUrl = site.base_url || (domain ? `https://${domain}` : '');
  if (siteSheet && baseUrl && !isUrl(baseUrl)) errors.push({ sheet: 'Khách hàng & Dự án', row: siteRow, field: 'base_url', message: 'base_url phải là http(s)' });
  if (site.sitemap_url && !isUrl(site.sitemap_url)) errors.push({ sheet: 'Khách hàng & Dự án', row: siteRow, field: 'sitemap_url', message: 'sitemap_url không hợp lệ' });
  const clientRaw = String(site.client_id || '').trim();
  const projectRaw = site['project_id (seo_projects)'] || '';
  if (projectRaw && !UUID_RE.test(projectRaw)) errors.push({ sheet: 'Khách hàng & Dự án', row: siteRow, field: 'project_id (seo_projects)', message: 'project_id phải là UUID hoặc để trống' });

  const seeds: SeoImportBundle['seeds'] = [];
  const seedSheet = sheetRows(workbook, 'Từ khoá gốc');
  seedSheet?.rows.forEach((row) => {
    if (!row.values.keyword) errors.push({ sheet: 'Từ khoá gốc', row: row.row, field: 'keyword', message: 'Thiếu từ khoá' });
    else seeds.push({ industry: row.values.industry || null, keyword: row.values.keyword, source: row.values.source || 'manual', active: row.values.active !== 'FALSE' });
  });

  const competitors: SeoImportBundle['competitors'] = [];
  sheetRows(workbook, 'Đối thủ')?.rows.forEach((row) => {
    if (!row.values.domain) errors.push({ sheet: 'Đối thủ', row: row.row, field: 'domain', message: 'Thiếu domain đối thủ' });
    else competitors.push({
      name: row.values.ten_doi_thu || row.values.domain,
      domain: row.values.domain,
      aliases: (row.values['ten_khac (aliases)'] || '').split(/[|,]/).map((item) => item.trim()).filter(Boolean),
    });
  });

  const brand = sheetRows(workbook, 'Thương hiệu & sameAs')?.rows[0];
  const faq: Array<{ q: string; a: string }> = [];
  let faqPage: string | null = null;
  sheetRows(workbook, 'FAQ')?.rows.forEach((row) => {
    if (!row.values.cau_hoi) errors.push({ sheet: 'FAQ', row: row.row, field: 'cau_hoi', message: 'Thiếu câu hỏi' });
    if (!row.values.cau_tra_loi) errors.push({ sheet: 'FAQ', row: row.row, field: 'cau_tra_loi', message: 'Thiếu câu trả lời' });
    if (row.values.cau_hoi && row.values.cau_tra_loi) faq.push({ q: row.values.cau_hoi, a: row.values.cau_tra_loi });
    if (row.values.faq_page_url) faqPage = row.values.faq_page_url;
  });

  const tracked: SeoImportBundle['tracked'] = [];
  sheetRows(workbook, 'Từ khoá theo dõi')?.rows.forEach((row) => {
    if (!row.values.keyword) errors.push({ sheet: 'Từ khoá theo dõi', row: row.row, field: 'keyword', message: 'Thiếu từ khoá theo dõi' });
    const device = (row.values.device || 'desktop').toLowerCase();
    if (device !== 'desktop' && device !== 'mobile') errors.push({ sheet: 'Từ khoá theo dõi', row: row.row, field: 'device', message: 'device chỉ nhận desktop hoặc mobile' });
    const depth = Number(row.values.depth || 30);
    if (!Number.isFinite(depth) || depth <= 0) errors.push({ sheet: 'Từ khoá theo dõi', row: row.row, field: 'depth', message: 'depth phải là số dương' });
    if (row.values.keyword && (device === 'desktop' || device === 'mobile') && depth > 0) {
      tracked.push({
        keyword: row.values.keyword,
        targetUrl: row.values.target_url || null,
        locationCode: Number(row.values.location_code || 2704),
        languageCode: row.values.language_code || 'vi',
        device,
        depth,
        priority: Number(row.values.priority || 2),
        active: row.values.active !== 'FALSE',
      });
    }
  });

  const prompts: SeoImportBundle['prompts'] = [];
  sheetRows(workbook, 'GEO prompts')?.rows.forEach((row) => {
    if (!row.values.prompt_text) errors.push({ sheet: 'GEO prompts', row: row.row, field: 'prompt_text', message: 'Thiếu prompt' });
    else prompts.push({ industry: row.values.industry || null, intent: row.values.intent || null, promptText: row.values.prompt_text, priority: Number(row.values.priority || 2) });
  });

  const workflows: string[] = [];
  sheetRows(workbook, 'Workflow & Ngân sách')?.rows.forEach((row) => {
    const code = (row.values.workflow || '').toUpperCase();
    if (!code) return;
    if (!/^WF(0[1-9]|1[0-5])$/.test(code)) errors.push({ sheet: 'Workflow & Ngân sách', row: row.row, field: 'workflow', message: 'Mã workflow phải là WF01–WF15' });
    const flag = (row.values.bat_tat || '').toLowerCase();
    if (flag && !['bật', 'bat', 'tắt', 'tat', 'true', 'false'].includes(flag)) {
      errors.push({ sheet: 'Workflow & Ngân sách', row: row.row, field: 'bat_tat', message: 'bat_tat chỉ nhận Bật hoặc Tắt' });
    }
    if (/^WF(0[1-9]|1[0-5])$/.test(code) && !['tắt', 'tat', 'false'].includes(flag)) workflows.push(code);
  });

  if (errors.length || !siteSheet) return { errors, bundle: null };
  const brandNames = (brand?.values.ten_thuong_hieu || domain).split(/[|,]/).map((item) => item.trim()).filter(Boolean);
  return {
    errors: [],
    bundle: {
      customerId,
      customerName: site.khach_hang_crm || '',
      clientId: clientRaw || null,
      projectId: projectRaw || null,
      projectName: site.du_an || domain,
      domain,
      baseUrl,
      sitemapUrl: site.sitemap_url || null,
      gscProperty: site.gsc_property || null,
      industry: site.industry || null,
      urlPattern: site.url_pattern || null,
      language: site.ngon_ngu || 'vi',
      market: site.thi_truong || 'VN',
      competitors,
      seeds,
      brandNames,
      entity: {
        orgType: brand?.values.org_type || 'Organization',
        legalName: brand?.values.legal_name || brandNames[0] || domain,
        alternateNames: (brand?.values.alternate_names || '').split(/[|,]/).map((item) => item.trim()).filter(Boolean),
        logoUrl: brand?.values.logo_url || null,
        sameAs: (brand?.values['same_as (URL hồ sơ chính thức)'] || '').split(/[\s,|]+/).map((item) => item.trim()).filter((item) => item.startsWith('http')),
        addressCountry: brand?.values.address_country || 'VN',
        faq,
        faqPageUrl: faqPage,
      },
      tracked,
      prompts,
      workflows,
      // nguoi_duyet in the workbook is not an approver. Approval stays CEO / MKL.
      channel: readReceiveChannel(site.kenh_nhan || ''),
    },
  };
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
