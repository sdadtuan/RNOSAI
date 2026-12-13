import ExcelJS from 'exceljs';
import { ImportError, SeoImportBundle } from './seo-excel';

export interface ImportWarning {
  sheet: string;
  row: number;
  message: string;
}

export interface ImportSummary {
  sites: number;
  seeds: number;
  tracked: number;
  competitors: number;
  same_as: number;
  faq: number;
  caps_to_apply: number;
  caps_skipped: number;
  workflows_on: number;
  example_rows: number;
}

export interface ParsedImport {
  bundles: SeoImportBundle[];
  errors: ImportError[];
  warnings: ImportWarning[];
  summary: ImportSummary;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SYSTEM_WF = new Set(['WF07', 'WF09', 'WF10']);

function cellText(value: ExcelJS.CellValue): string {
  if (value == null) return '';
  if (typeof value === 'object' && 'text' in value && value.text) return String(value.text).trim();
  if (typeof value === 'object' && 'richText' in value && Array.isArray(value.richText)) {
    return value.richText.map((part) => part.text).join('').trim();
  }
  if (typeof value === 'object' && 'result' in value) return cellText(value.result as ExcelJS.CellValue);
  return String(value).trim();
}

function sheetTable(workbook: ExcelJS.Workbook, name: string): { headers: string[]; rows: Array<{ row: number; values: Record<string, string> }>; exampleRows: number } | null {
  const sheet = workbook.getWorksheet(name);
  if (!sheet) return null;
  let headerRow = 0;
  const headers: string[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (headerRow) return;
    const values = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
    if (values.some((value) => ['domain', 'keyword', 'workflow', 'cau_hoi', 'ten_doi_thu', 'legal_name', 'provider'].includes(value))) {
      headerRow = rowNumber;
      headers.push(...values);
    }
  });
  if (!headerRow) return { headers: [], rows: [], exampleRows: 0 };
  const rows: Array<{ row: number; values: Record<string, string> }> = [];
  let exampleRows = 0;
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber <= headerRow) return;
    const raw = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
    if (raw.every((value) => !value)) return;
    const values: Record<string, string> = {};
    headers.forEach((header, index) => { if (header) values[header] = raw[index] ?? ''; });
    const note = (values.ghi_chu || '').trim().toLowerCase();
    if (note.includes('ví dụ') || note.includes('vi du')) {
      exampleRows += 1;
      return;
    }
    rows.push({ row: rowNumber, values });
  });
  return { headers, rows, exampleRows };
}

function isUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function siteKey(clientId: string, project: string): string {
  return `${clientId.trim().toLowerCase()}::${project.trim().toLowerCase()}`;
}

function emptyBundle(clientId: string, project: string): SeoImportBundle {
  return {
    customerId: '',
    customerName: '',
    clientId: clientId || null,
    projectId: null,
    projectName: project,
    domain: '',
    baseUrl: '',
    sitemapUrl: null,
    gscProperty: null,
    industry: null,
    language: 'vi',
    market: 'VN',
    competitors: [],
    seeds: [],
    brandNames: [],
    entity: { orgType: 'Organization', legalName: '', alternateNames: [], logoUrl: null, sameAs: [], addressCountry: 'VN', faq: [], faqPageUrl: null },
    tracked: [],
    prompts: [],
    workflows: [],
    channel: 'crm',
    caps: [],
  };
}

function splitList(value: string): string[] {
  return value.split(/[;,|]/).map((item) => item.trim()).filter(Boolean);
}

export async function parseSeoImport(buffer: Buffer): Promise<ParsedImport> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const errors: ImportError[] = [];
  const warnings: ImportWarning[] = [];
  const bundles = new Map<string, SeoImportBundle>();
  let exampleRows = 0;

  const ensure = (clientId: string, project: string, sheet: string, row: number): SeoImportBundle | null => {
    if (!project.trim()) {
      errors.push({ sheet, row, field: 'du_an', message: 'Chọn hoặc nhập tên dự án.' });
      return null;
    }
    const key = siteKey(clientId, project);
    const existing = bundles.get(key);
    if (existing) return existing;
    const created = emptyBundle(clientId, project);
    bundles.set(key, created);
    return created;
  };

  const known = new Set<string>();
  const requiredSheets = ['Khách hàng & Dự án', 'Từ khoá gốc', 'Đối thủ', 'Thương hiệu & sameAs', 'FAQ', 'Từ khoá theo dõi', 'Workflow & Ngân sách'];
  const present = workbook.worksheets.map((sheet) => sheet.name);
  for (const name of requiredSheets) {
    if (!workbook.getWorksheet(name)) {
      errors.push({ sheet: name, row: 0, field: 'sheet', message: `Thiếu sheet "${name}". Sheet trong file: ${present.join(', ') || '(không có)'}.` });
    }
  }
  const siteSheet = sheetTable(workbook, 'Khách hàng & Dự án');
  if (workbook.getWorksheet('Khách hàng & Dự án') && !siteSheet?.headers.length) {
    errors.push({ sheet: 'Khách hàng & Dự án', row: 4, field: 'header', message: 'Không thấy hàng tiêu đề trên sheet Khách hàng & Dự án.' });
  }
  exampleRows += siteSheet?.exampleRows ?? 0;
  siteSheet?.rows.forEach((row) => {
    const project = row.values.du_an || '';
    const clientId = (row.values.client_id || '').trim();
    const bundle = ensure(clientId, project, 'Khách hàng & Dự án', row.row);
    const customerId = row.values['customer_id (CRM)'] || '';
    if (customerId && !/^\d+$/.test(customerId) && customerId !== '(ID mẫu)') {
      errors.push({ sheet: 'Khách hàng & Dự án', row: row.row, field: 'customer_id (CRM)', message: 'customer_id phải là số CRM' });
    }
    const domain = (row.values.domain || '').replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
    if (!domain) errors.push({ sheet: 'Khách hàng & Dự án', row: row.row, field: 'domain', message: 'Thiếu domain' });
    else if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) errors.push({ sheet: 'Khách hàng & Dự án', row: row.row, field: 'domain', message: 'Domain không hợp lệ' });
    const baseUrl = row.values.base_url || (domain ? `https://${domain}` : '');
    if (baseUrl && !isUrl(baseUrl)) errors.push({ sheet: 'Khách hàng & Dự án', row: row.row, field: 'base_url', message: 'base_url phải là http(s)' });
    if (row.values.sitemap_url && !isUrl(row.values.sitemap_url)) errors.push({ sheet: 'Khách hàng & Dự án', row: row.row, field: 'sitemap_url', message: 'sitemap_url không hợp lệ' });
    const projectRaw = row.values['project_id (seo_projects)'] || '';
    const newProject = !projectRaw || projectRaw === '(ID mẫu)' || projectRaw === '(dự án mới)';
    if (projectRaw && !newProject && !UUID_RE.test(projectRaw) && !/^\d+$/.test(projectRaw)) {
      errors.push({ sheet: 'Khách hàng & Dự án', row: row.row, field: 'project_id (seo_projects)', message: 'project_id phải là id có sẵn, (ID mẫu) hoặc (dự án mới)' });
    }
    if ((row.values.nguoi_duyet || '').toLowerCase().includes('admin')) {
      warnings.push({ sheet: 'Khách hàng & Dự án', row: row.row, message: 'nguoi_duyet chỉ là ghi chú. Quyền duyệt là CEO / MKL.' });
    }
    if (!bundle) return;
    known.add(siteKey(clientId, project));
    bundle.customerId = /^\d+$/.test(customerId) ? customerId : bundle.customerId;
    bundle.customerName = row.values.khach_hang_crm || bundle.customerName;
    bundle.domain = domain || bundle.domain;
    bundle.baseUrl = baseUrl;
    bundle.sitemapUrl = row.values.sitemap_url || null;
    bundle.gscProperty = row.values.gsc_property || null;
    bundle.industry = row.values.industry || null;
    bundle.language = row.values.ngon_ngu || 'vi';
    bundle.market = row.values.thi_truong || 'VN';
    bundle.projectId = newProject ? null : projectRaw;
    bundle.channel = (row.values.kenh_nhan || '').toLowerCase().includes('pdf') ? 'pdf' : 'crm';
    bundle.projectKind = row.values.loai_du_an || null;
  });

  const attach = (sheetName: string, clientId: string, project: string, row: number): SeoImportBundle | null => {
    if (!project.trim()) {
      errors.push({ sheet: sheetName, row, field: 'du_an', message: 'Chọn hoặc nhập tên dự án.' });
      return null;
    }
    const key = siteKey(clientId, project);
    if (known.size && !known.has(key)) {
      errors.push({ sheet: sheetName, row, field: 'du_an', message: `Không có dự án ${project} của client ${clientId || '—'}` });
      return null;
    }
    return ensure(clientId, project, sheetName, row);
  };

  const seeds = sheetTable(workbook, 'Từ khoá gốc');
  exampleRows += seeds?.exampleRows ?? 0;
  seeds?.rows.forEach((row) => {
    const bundle = attach('Từ khoá gốc', row.values.client_id || '', row.values.du_an || '', row.row);
    if (!row.values.keyword) errors.push({ sheet: 'Từ khoá gốc', row: row.row, field: 'keyword', message: 'Thiếu từ khoá' });
    const source = row.values.source || 'manual';
    if (source && !['manual', 'sheet', 'gsc-export'].includes(source)) errors.push({ sheet: 'Từ khoá gốc', row: row.row, field: 'source', message: 'source chỉ nhận manual, sheet hoặc gsc-export' });
    if (bundle && row.values.keyword) bundle.seeds.push({ industry: row.values.industry || null, keyword: row.values.keyword, source, active: row.values.active !== 'FALSE' });
  });

  const rivals = sheetTable(workbook, 'Đối thủ');
  exampleRows += rivals?.exampleRows ?? 0;
  rivals?.rows.forEach((row) => {
    const bundle = attach('Đối thủ', row.values.client_id || '', row.values.du_an || '', row.row);
    const domains = splitList(row.values.domain || '');
    if (!domains.length) errors.push({ sheet: 'Đối thủ', row: row.row, field: 'domain', message: 'Thiếu domain đối thủ' });
    if (bundle && domains.length) bundle.competitors.push({ name: row.values.ten_doi_thu || domains[0], domain: domains.join(';'), aliases: splitList(row.values['ten_khac (aliases)'] || '') });
  });

  const brand = sheetTable(workbook, 'Thương hiệu & sameAs');
  exampleRows += brand?.exampleRows ?? 0;
  brand?.rows.forEach((row) => {
    const bundle = attach('Thương hiệu & sameAs', row.values.client_id || '', row.values.du_an || '', row.row);
    const link = row.values['same_as (URL hồ sơ chính thức)'] || '';
    if (link.includes('<')) {
      warnings.push({ sheet: 'Thương hiệu & sameAs', row: row.row, message: 'Bỏ qua sameAs giữ chỗ. Chỉ lưu URL thật.' });
    } else if (bundle && link.startsWith('http') && !bundle.entity.sameAs.includes(link)) {
      bundle.entity.sameAs.push(link);
    }
    if (!bundle) return;
    if (!bundle.entity.legalName && row.values.legal_name) {
      bundle.entity.orgType = row.values.org_type || bundle.entity.orgType;
      bundle.entity.legalName = row.values.legal_name;
      bundle.entity.logoUrl = row.values.logo_url || null;
      bundle.entity.addressCountry = row.values.address_country || 'VN';
      bundle.entity.alternateNames = splitList(row.values.alternate_names || '');
      bundle.brandNames = splitList(row.values.ten_thuong_hieu || '');
    }
  });

  const faq = sheetTable(workbook, 'FAQ');
  exampleRows += faq?.exampleRows ?? 0;
  faq?.rows.forEach((row) => {
    const bundle = attach('FAQ', row.values.client_id || '', row.values.du_an || '', row.row);
    if ((row.values.hien_thi_tren_trang || '').toUpperCase() !== 'TRUE') {
      warnings.push({ sheet: 'FAQ', row: row.row, message: 'FAQ không hiển thị trên trang nên không được dùng.' });
      return;
    }
    if (!row.values.cau_hoi) errors.push({ sheet: 'FAQ', row: row.row, field: 'cau_hoi', message: 'Thiếu câu hỏi' });
    if (bundle && row.values.cau_hoi && row.values.cau_tra_loi) {
      bundle.entity.faq.push({ q: row.values.cau_hoi, a: row.values.cau_tra_loi });
      if (row.values.faq_page_url) bundle.entity.faqPageUrl = row.values.faq_page_url;
    }
  });

  const tracked = sheetTable(workbook, 'Từ khoá theo dõi');
  exampleRows += tracked?.exampleRows ?? 0;
  tracked?.rows.forEach((row) => {
    const bundle = attach('Từ khoá theo dõi', row.values.client_id || '', row.values.du_an || '', row.row);
    if (!row.values.keyword) errors.push({ sheet: 'Từ khoá theo dõi', row: row.row, field: 'keyword', message: 'Thiếu từ khoá theo dõi' });
    const device = (row.values.device || 'desktop').toLowerCase();
    if (device !== 'desktop' && device !== 'mobile') errors.push({ sheet: 'Từ khoá theo dõi', row: row.row, field: 'device', message: 'device chỉ nhận desktop hoặc mobile' });
    const depth = Number(row.values.depth || 30);
    if (![10, 20, 30, 50, 100].includes(depth)) errors.push({ sheet: 'Từ khoá theo dõi', row: row.row, field: 'depth', message: 'depth phải là 10, 20, 30, 50 hoặc 100' });
    if (bundle && row.values.keyword && (device === 'desktop' || device === 'mobile') && [10, 20, 30, 50, 100].includes(depth)) {
      bundle.tracked.push({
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

  const flows = workbook.getWorksheet('Workflow & Ngân sách');
  if (flows) {
    let mode: 'workflow' | 'budget' | 'seek' = 'seek';
    let headers: string[] = [];
    flows.eachRow((row, rowNumber) => {
      const values = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
      if (values.some((value) => value.startsWith('Ngân sách'))) { mode = 'budget'; headers = []; return; }
      if (mode === 'seek' && values.includes('workflow')) { mode = 'workflow'; headers = values; return; }
      if (mode === 'budget' && values.includes('provider')) { headers = values; return; }
      if (values.every((value) => !value)) { if (mode === 'workflow') mode = 'seek'; return; }
      const record: Record<string, string> = {};
      headers.forEach((header, index) => { if (header) record[header] = values[index] ?? ''; });
      if ((record.ghi_chu || '').toLowerCase().includes('ví dụ') || (record.ghi_chu || '').toLowerCase().includes('vi du')) { exampleRows += 1; return; }
      if (mode === 'workflow') {
        const code = (record.workflow || '').toUpperCase();
        if (!code) return;
        if (SYSTEM_WF.has(code)) { warnings.push({ sheet: 'Workflow & Ngân sách', row: rowNumber, message: `${code} là chức năng hệ thống, bỏ qua.` }); return; }
        if (!/^WF(0[1-9]|1[0-5])$/.test(code)) { errors.push({ sheet: 'Workflow & Ngân sách', row: rowNumber, field: 'workflow', message: 'Mã workflow phải là WF01–WF15' }); return; }
        const on = !['tắt', 'tat', 'false'].includes((record.bat_tat || '').toLowerCase());
        if (on) bundles.forEach((bundle) => { if (!bundle.workflows.includes(code)) bundle.workflows.push(code); });
      }
      if (mode === 'budget' && record.provider) {
        const cap = record.daily_cap_usd.trim();
        if (!cap) return;
        const amount = Number(cap.replace(',', '.'));
        if (!Number.isFinite(amount)) { errors.push({ sheet: 'Workflow & Ngân sách', row: rowNumber, field: 'daily_cap_usd', message: 'Trần phải là số' }); return; }
        bundles.forEach((bundle) => bundle.caps?.push({ provider: record.provider.toLowerCase(), dailyCapUsd: amount, enabled: record.enabled !== 'FALSE' }));
      }
    });
  }

  if (exampleRows) warnings.unshift({ sheet: 'Khách hàng & Dự án', row: 0, message: `Đã bỏ qua ${exampleRows} dòng ví dụ` });
  const list = [...bundles.values()];
  const summary: ImportSummary = {
    sites: list.length,
    seeds: list.reduce((sum, bundle) => sum + bundle.seeds.length, 0),
    tracked: list.reduce((sum, bundle) => sum + bundle.tracked.length, 0),
    competitors: list.reduce((sum, bundle) => sum + bundle.competitors.length, 0),
    same_as: list.reduce((sum, bundle) => sum + bundle.entity.sameAs.length, 0),
    faq: list.reduce((sum, bundle) => sum + bundle.entity.faq.length, 0),
    caps_to_apply: list.reduce((sum, bundle) => sum + (bundle.caps?.length ?? 0), 0),
    caps_skipped: 0,
    workflows_on: list.reduce((sum, bundle) => sum + bundle.workflows.length, 0),
    example_rows: exampleRows,
  };
  return { bundles: list, errors, warnings, summary };
}
