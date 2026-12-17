import ExcelJS from 'exceljs';
import type { LibraryPricingConfig } from './catalog-library-formula';

export const LIBRARY_GROUP_ORDER = ['BOT', 'DSH', 'BI', 'CRM', 'CS', 'EM', 'MAU', 'ADS', 'SEO', 'TM', 'WEB', 'ZOA'] as const;

const PHASE_BY_SEGMENT = ['K', 'N', 'P', 'S', 'T', 'D', 'B', 'V'] as const;

export type ParsedQuoteRole = {
  role_id: string;
  name: string;
  productive_hours: number;
  reference_hourly: number | null;
  applied_hourly: number | null;
  staff_status: string | null;
};

export type ParsedLibraryTask = {
  code: string;
  group_prefix: string;
  group_name: string;
  task_title: string;
  task_description: string;
  deliverable: string | null;
  hours: number;
  role_name: string;
  role_id: string | null;
  hourly_rate: number | null;
  labor_cost: number | null;
  management_fee: number | null;
  sell_price: number | null;
  phase_code: string;
  seq_in_phase: number;
  sort_order: number;
};

export type ParsedLibraryWorkbook = {
  config: LibraryPricingConfig;
  roles: ParsedQuoteRole[];
  tasks: ParsedLibraryTask[];
  group_names: Record<string, string>;
};

export function cellPlain(value: ExcelJS.CellValue): string | number | boolean | null {
  if (value == null) return null;
  if (typeof value === 'object' && 'result' in value && value.result != null) return value.result as string | number | boolean;
  if (typeof value === 'object' && 'richText' in value) {
    return (value as ExcelJS.CellRichTextValue).richText.map((part) => part.text).join('');
  }
  if (value instanceof Date) return value.toISOString();
  return value as string | number | boolean;
}

export function cellNumber(value: ExcelJS.CellValue): number | null {
  const plain = cellPlain(value);
  if (plain == null || plain === '') return null;
  const n = Number(plain);
  return Number.isFinite(n) ? n : null;
}

export function cellText(value: ExcelJS.CellValue): string {
  const plain = cellPlain(value);
  return plain == null ? '' : String(plain).trim();
}

export function parseDeliverable(description: string): string | null {
  const match = description.match(/Đầu ra:\s*(.+)$/i);
  return match ? match[1].trim() : null;
}

export function taskGroupPrefix(taskId: string): string {
  return taskId.split('-')[0]?.toUpperCase() ?? '';
}

export function mapPhaseCode(taskId: string): { phase_code: string; seq_in_phase: number; sort_order: number } {
  const parts = taskId.split('-');
  const mid = Number(parts[1] ?? 1);
  const seq = Number(parts[2] ?? 0);
  const phase_code = PHASE_BY_SEGMENT[(Math.max(1, mid) - 1) % PHASE_BY_SEGMENT.length] ?? 'K';
  const sort_order = mid * 100 + seq;
  return { phase_code, seq_in_phase: seq, sort_order };
}

const POSITION_BY_ROLE: Record<string, string> = {
  AM: 'ACM',
  AE: 'AE',
  MKL: 'MKL',
  CEO: 'CEO',
};

export function quoteRolePositionCode(roleId: string): string | null {
  return POSITION_BY_ROLE[roleId.toUpperCase()] ?? null;
}

function headerMap(row: ExcelJS.Row): Map<number, string> {
  const map = new Map<number, string>();
  row.eachCell({ includeEmpty: true }, (cell, col) => {
    map.set(col, cellText(cell.value));
  });
  return map;
}

function rowObject(row: ExcelJS.Row, headers: Map<number, string>): Record<string, ExcelJS.CellValue> {
  const out: Record<string, ExcelJS.CellValue> = {};
  headers.forEach((name, col) => {
    if (!name) return;
    out[name] = row.getCell(col).value;
  });
  return out;
}

export async function parsePricingLibraryWorkbook(buffer: Buffer): Promise<ParsedLibraryWorkbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer);

  const roleSheet = wb.getWorksheet('ROLE_MASTER');
  const taskSheet = wb.getWorksheet('THU_VIEN_DICH_VU');
  const configSheet = wb.getWorksheet('CAU_HINH');
  if (!roleSheet || !taskSheet || !configSheet) {
    throw new Error('missing_sheets');
  }

  const roleHeaders = headerMap(roleSheet.getRow(1));
  const nameToRoleId = new Map<string, string>();
  const roles: ParsedQuoteRole[] = [];
  for (let r = 2; r <= roleSheet.rowCount; r++) {
    const row = rowObject(roleSheet.getRow(r), roleHeaders);
    const role_id = cellText(row['Role ID']);
    if (!role_id) continue;
    const name = cellText(row['Vai trò thực hiện']);
    const productive_hours = cellNumber(row['Giờ hữu ích/tháng']) ?? 140;
    const reference_hourly = cellNumber(row['Đơn giá/giờ tham chiếu (VND)']);
    const applied_hourly = cellNumber(row['Đơn giá/giờ áp dụng (VND)']);
    const staff_status = cellText(row['Trạng thái nhân sự']) || null;
    roles.push({ role_id, name, productive_hours, reference_hourly, applied_hourly, staff_status });
    if (name) nameToRoleId.set(name.toLowerCase(), role_id);
  }

  let management_fee_pct = '0.08';
  let target_margin_pct = '0.40';
  const cfgHeaders = headerMap(configSheet.getRow(1));
  for (let r = 2; r <= configSheet.rowCount; r++) {
    const row = rowObject(configSheet.getRow(r), cfgHeaders);
    const key = cellText(row['Thông số']);
    const val = cellNumber(row['Giá trị']);
    if (key.includes('phí quản lý') && val != null) management_fee_pct = String(val);
    if (key.includes('Biên lợi nhuận') && val != null) target_margin_pct = String(val);
  }
  const config: LibraryPricingConfig = { management_fee_pct, target_margin_pct };

  const taskHeaders = headerMap(taskSheet.getRow(1));
  const tasks: ParsedLibraryTask[] = [];
  const group_names: Record<string, string> = {};
  let order = 0;
  for (let r = 2; r <= taskSheet.rowCount; r++) {
    const row = rowObject(taskSheet.getRow(r), taskHeaders);
    const code = cellText(row['Task ID']);
    if (!code || !code.includes('-')) continue;
    const group_prefix = taskGroupPrefix(code);
    const group_name = cellText(row['Nhóm Dịch Vụ']);
    if (group_name) group_names[group_prefix] = group_name;
    const task_title = cellText(row['Đầu công việc']);
    const task_description = cellText(row['Mô tả công việc']);
    const hours = cellNumber(row['Thời gian (giờ)']) ?? 0;
    const role_name = cellText(row['Vai trò thực hiện']);
    const role_id = nameToRoleId.get(role_name.toLowerCase()) ?? null;
    const { phase_code, seq_in_phase, sort_order } = mapPhaseCode(code);
    order += 1;
    tasks.push({
      code,
      group_prefix,
      group_name: group_name || group_names[group_prefix] || group_prefix,
      task_title,
      task_description,
      deliverable: parseDeliverable(task_description),
      hours,
      role_name,
      role_id,
      hourly_rate: cellNumber(row['Đơn giá/giờ (VND)']),
      labor_cost: cellNumber(row['Giá cost (VND)']),
      management_fee: cellNumber(row['Phí quản lý (VND)']),
      sell_price: cellNumber(row['Giá bán (Biên lợi nhuận 40%)']),
      phase_code,
      seq_in_phase,
      sort_order: order,
    });
  }

  return { config, roles, tasks, group_names };
}