import { existsSync } from 'fs';
import { join } from 'path';
import ExcelJS from 'exceljs';
import { deadlineToXlsxDdMmYyyy } from './impl-plan-date.util';

export type ImplPlanXlsxRow = {
  group_code: string;
  group_name: string;
  title: string;
  qty: number;
  assignee_name: string;
  deadline: string | null;
  acceptance_criteria: string | null;
  notes: string | null;
};

export type ImplPlanXlsxMeta = {
  project_code: string;
  leader_name: string;
  version_label: string;
  status_line: string;
};

export const HEADERS = ['STT', 'ĐẦU CÔNG VIỆC', 'SỐ LƯỢNG', 'NGƯỜI THỰC HIỆN', 'DEADLINE', 'NGHIỆM THU', 'GHI CHÚ'];
export const IMPL_PLAN_XLSX_TITLE = 'PTT ADS  |  KẾ HOẠCH MARKETING CHI TIẾT';
export const IMPL_PLAN_XLSX_SECTION_ROW = 5;
export const IMPL_PLAN_XLSX_HEADER_ROW = 6;
export const IMPL_PLAN_XLSX_SHEET = 'KE HOACH MARKETING';
export const TEMPLATE_FILE = 'ke-hoach-template.xlsx';

/** Column widths A..G from the marketing plan template (character widths). */
export const IMPL_PLAN_XLSX_COLUMN_WIDTHS = [9, 36, 14, 24, 19, 54, 34] as const;
/** ExcelJS omits width exactly 9 from OOXML (default); nudge so col A customWidth is written. */
const COL_A_PERSIST_WIDTH = 9.001;

const FORBIDDEN_HEADERS = /chi phí|lương|margin|giờ-cost|cost/i;
export function resolveKeHoachTemplatePath(): string | null {
  const candidates = [
    join(__dirname, '..', 'assets', 'impl-plans', TEMPLATE_FILE),
    join(__dirname, '..', '..', 'src', 'assets', 'impl-plans', TEMPLATE_FILE),
    join(process.cwd(), 'src', 'assets', 'impl-plans', TEMPLATE_FILE),
    join(process.cwd(), 'assets', 'impl-plans', TEMPLATE_FILE),
    join(process.cwd(), 'dist', 'assets', 'impl-plans', TEMPLATE_FILE),
    join(process.cwd(), 'dist', 'local-solution-export', 'assets', 'impl-plans', TEMPLATE_FILE),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function cloneStyle(cell: ExcelJS.Cell): Partial<ExcelJS.Style> {
  if (!cell?.style) return {};
  return JSON.parse(JSON.stringify(cell.style)) as Partial<ExcelJS.Style>;
}

function paintCell(cell: ExcelJS.Cell, style: Partial<ExcelJS.Style>, value?: ExcelJS.CellValue): void {
  cell.style = JSON.parse(JSON.stringify(style)) as Partial<ExcelJS.Style>;
  if (value !== undefined) cell.value = value;
}

function clearCell(cell: ExcelJS.Cell): void {
  cell.value = null;
  cell.style = {};
}

function clearMergesFromRow(sheet: ExcelJS.Worksheet, minRow: number): void {
  for (const key of [...(sheet.model.merges ?? [])]) {
    const m = /^([A-Z]+)(\d+)/.exec(key);
    if (!m) continue;
    const startRow = Number(m[2]);
    if (startRow >= minRow) {
      try {
        sheet.unMergeCells(key);
      } catch {
        // ignore stale merge keys
      }
    }
  }
}

function applyColumnWidths(sheet: ExcelJS.Worksheet): void {
  IMPL_PLAN_XLSX_COLUMN_WIDTHS.forEach((w, i) => {
    const width = i === 0 && w === 9 ? COL_A_PERSIST_WIDTH : w;
    sheet.getColumn(i + 1).width = width;
  });
}

function trimSheetToRow(sheet: ExcelJS.Worksheet, maxRow: number): void {
  const extra = sheet.rowCount - maxRow;
  if (extra > 0) sheet.spliceRows(maxRow + 1, extra);
  const internal = sheet as unknown as { _rows?: unknown[]; _lastRowNumber?: number };
  if (Array.isArray(internal._rows) && internal._rows.length > maxRow) {
    internal._rows.length = maxRow;
  }
  if (internal._lastRowNumber != null && internal._lastRowNumber > maxRow) {
    internal._lastRowNumber = maxRow;
  }
}

function groupsInFileOrder(rows: ImplPlanXlsxRow[]): Array<{ key: string; name: string; rows: ImplPlanXlsxRow[] }> {
  const ordered: Array<{ key: string; name: string; rows: ImplPlanXlsxRow[] }> = [];
  const index = new Map<string, number>();
  for (const row of rows) {
    const key = row.group_code || row.group_name || 'OTHER';
    const name = row.group_name || row.group_code || 'OTHER';
    if (!index.has(key)) {
      index.set(key, ordered.length);
      ordered.push({ key, name, rows: [] });
    }
    ordered[index.get(key)!].rows.push(row);
  }
  return ordered;
}

function metaLine(meta: ImplPlanXlsxMeta): string {
  const status = String(meta.status_line ?? '').trim().toUpperCase();
  return `PROJECT  ${meta.project_code}     |     MARKETING LEADER  ${meta.leader_name}     |     PHIÊN BẢN  ${meta.version_label}     |     ${status}`;
}

async function loadTemplateWorkbook(): Promise<ExcelJS.Workbook> {
  const path = resolveKeHoachTemplatePath();
  if (!path) throw new Error('Missing ke-hoach marketing template asset');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  return wb;
}

export async function loadTemplateWorksheetForTest(): Promise<ExcelJS.Worksheet | null> {
  try {
    const wb = await loadTemplateWorkbook();
    return wb.getWorksheet(IMPL_PLAN_XLSX_SHEET) ?? wb.worksheets[0] ?? null;
  } catch {
    return null;
  }
}

export async function buildImplPlanMarketingXlsx(
  meta: ImplPlanXlsxMeta,
  rows: ImplPlanXlsxRow[],
): Promise<Buffer> {
  const wb = await loadTemplateWorkbook();
  const sheet = wb.getWorksheet(IMPL_PLAN_XLSX_SHEET);
  if (!sheet) throw new Error('Template sheet missing');

  const protoGroup = sheet.getRow(7);
  const protoDataA = sheet.getRow(8);
  const protoDataB = sheet.getRow(9);
  const protoTotal = sheet.getRow(18);
  const groupStyle = cloneStyle(protoGroup.getCell(1));
  const dataStylesA = [1, 2, 3, 4, 5, 6, 7].map((c) => cloneStyle(protoDataA.getCell(c)));
  const dataStylesB = [1, 2, 3, 4, 5, 6, 7].map((c) => cloneStyle(protoDataB.getCell(c)));
  const totalStyles = [1, 2, 3, 4, 5, 6, 7].map((c) => cloneStyle(protoTotal.getCell(c)));
  const groupRowHeight = protoGroup.height ?? 32;
  const dataRowHeight = protoDataA.height ?? 56;
  const totalRowHeight = protoTotal.height ?? 34;

  const last = sheet.rowCount;
  if (last >= 7) sheet.spliceRows(7, last - 6);
  clearMergesFromRow(sheet, 7);
  applyColumnWidths(sheet);

  paintCell(sheet.getCell('A1'), cloneStyle(sheet.getCell('A1')), IMPL_PLAN_XLSX_TITLE);
  paintCell(sheet.getCell('A3'), cloneStyle(sheet.getCell('A3')), metaLine(meta));

  let rowNum = 7;
  let stt = 0;
  const grouped = groupsInFileOrder(rows);
  const countParts: string[] = [];
  const sumParts: string[] = [];

  grouped.forEach((group, gi) => {
    const label = `${String(gi + 1).padStart(2, '0')}  /  ${(group.name || group.key).toUpperCase()}`;
    sheet.mergeCells(rowNum, 1, rowNum, 7);
    const gRow = sheet.getRow(rowNum);
    gRow.height = groupRowHeight;
    for (let col = 1; col <= 7; col += 1) {
      paintCell(gRow.getCell(col), groupStyle, col === 1 ? label : undefined);
    }
    rowNum += 1;

    const dataStart = rowNum;
    group.rows.forEach((r, ri) => {
      stt += 1;
      const styles = ri % 2 === 0 ? dataStylesA : dataStylesB;
      const dRow = sheet.getRow(rowNum);
      dRow.height = dataRowHeight;
      const vals: ExcelJS.CellValue[] = [
        String(stt).padStart(2, '0'),
        r.title,
        Number(r.qty),
        r.assignee_name,
        deadlineToXlsxDdMmYyyy(r.deadline),
        r.acceptance_criteria ?? '',
        r.notes ?? '',
      ];
      vals.forEach((v, i) => paintCell(dRow.getCell(i + 1), styles[i], v));
      rowNum += 1;
    });
    const dataEnd = rowNum - 1;
    if (dataEnd >= dataStart) {
      countParts.push(`COUNTA(B${dataStart}:B${dataEnd})`);
      sumParts.push(`C${dataStart}:C${dataEnd}`);
    }
  });

  const spacerRow = sheet.getRow(rowNum);
  delete (spacerRow as { height?: number }).height;
  for (let c = 1; c <= 7; c += 1) {
    clearCell(spacerRow.getCell(c));
  }
  rowNum += 1;

  const totalRow = sheet.getRow(rowNum);
  totalRow.height = totalRowHeight;
  sheet.mergeCells(rowNum, 1, rowNum, 2);
  sheet.mergeCells(rowNum, 4, rowNum, 5);
  paintCell(totalRow.getCell(1), totalStyles[0], 'TỔNG SỐ ĐẦU CÔNG VIỆC');
  paintCell(totalRow.getCell(2), totalStyles[1]);
  if (countParts.length) {
    paintCell(totalRow.getCell(3), totalStyles[2], { formula: countParts.join('+'), result: stt });
  } else {
    paintCell(totalRow.getCell(3), totalStyles[2], 0);
  }
  paintCell(totalRow.getCell(4), totalStyles[3], 'TỔNG SỐ LƯỢNG');
  paintCell(totalRow.getCell(5), totalStyles[4]);
  if (sumParts.length) {
    paintCell(totalRow.getCell(6), totalStyles[5], { formula: `SUM(${sumParts.join(',')})` });
  } else {
    paintCell(totalRow.getCell(6), totalStyles[5], 0);
  }
  paintCell(totalRow.getCell(7), totalStyles[6]);

  trimSheetToRow(sheet, rowNum);
  applyColumnWidths(sheet);

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

export function assertImplPlanXlsxHeaders(sheet: ExcelJS.Worksheet): void {
  const headerRow = IMPL_PLAN_XLSX_HEADER_ROW;
  const headerTexts: string[] = [];
  for (let col = 1; col <= 14; col += 1) {
    const v = sheet.getRow(headerRow).getCell(col).text ?? String(sheet.getRow(headerRow).getCell(col).value ?? '');
    if (v) headerTexts.push(v);
  }
  for (const expected of HEADERS) {
    if (!headerTexts.some((h) => h.toUpperCase() === expected.toUpperCase())) {
      throw new Error(`Missing header: ${expected}`);
    }
  }
  for (const h of headerTexts) {
    if (FORBIDDEN_HEADERS.test(h)) {
      throw new Error(`Forbidden cost column header: ${h}`);
    }
  }
}

export function implPlanXlsxMergeKeys(sheet: ExcelJS.Worksheet): string[] {
  return [...(sheet.model.merges ?? [])];
}