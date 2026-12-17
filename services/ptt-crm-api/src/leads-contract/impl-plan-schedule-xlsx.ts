import ExcelJS from 'exceljs';
import { ictDate, ictParts } from '../leads-funnel/business-hours.util';
import type { PlanProposalComputedRow, PlanProposalSummary } from './impl-plan-proposal.util';
import {
  formatImplServiceGroup,
  formatScheduleDateTime,
  type DailyScheduleBlock,
  type ScheduleExportBundle,
  type ScheduleExportRowMeta,
} from './impl-plan-schedule-export.util';
import { ganttHoursByDay } from './impl-plan-schedule-export.util';

const COLOR = {
  dark: 'FF174F31',
  mid: 'FF35884D',
  white: 'FFFFFFFF',
  light: 'FFEAF4E4',
  textDark: 'FF20382B',
  muted: 'FF5C6F63',
} as const;

const FONT = 'Calibri';
const BODY = 12;
const HEADER = 12;
const TITLE = 16;
const HOUR_FMT = '0.0#';
const PCT_FMT = '0%';

type PaintOpts = {
  font?: Partial<ExcelJS.Font>;
  fill?: string;
  alignment?: Partial<ExcelJS.Alignment>;
  numFmt?: string;
};

function paint(cell: ExcelJS.Cell, opts: PaintOpts) {
  const argb = opts.fill;
  const style: Partial<ExcelJS.Style> = {
    font: {
      name: opts.font?.name ?? FONT,
      size: opts.font?.size ?? BODY,
      bold: Boolean(opts.font?.bold),
      color: opts.font?.color,
    },
    fill: argb
      ? { type: 'pattern', pattern: 'solid', fgColor: { argb }, bgColor: { argb } }
      : { type: 'pattern', pattern: 'none' },
    alignment: { wrapText: true, vertical: 'middle', ...(opts.alignment ?? {}) },
    numFmt: opts.numFmt ?? 'General',
    border: {
      top: { style: 'thin', color: { argb: 'FFD0D7D2' } },
      left: { style: 'thin', color: { argb: 'FFD0D7D2' } },
      bottom: { style: 'thin', color: { argb: 'FFD0D7D2' } },
      right: { style: 'thin', color: { argb: 'FFD0D7D2' } },
    },
  };
  cell.style = JSON.parse(JSON.stringify(style)) as Partial<ExcelJS.Style>;
}

function formatHoursVi(hours: number): string {
  return new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 0, maximumFractionDigits: 1 }).format(hours);
}

function ganttDayHeader(ymd: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return ymd;
  const at = ictDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0);
  const wd = ictParts(at).weekday;
  const iso = wd === 0 ? 7 : wd;
  const short = ['', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'][iso] ?? '';
  return `${short} ${match[3]}/${match[2]}`;
}

type SheetTitle = {
  headline: string;
  subtitle: string;
};

function applyTitleBlock(sheet: ExcelJS.Worksheet, title: SheetTitle, headerRow: number, colCount: number) {
  sheet.mergeCells(1, 1, 1, colCount);
  const titleCell = sheet.getRow(1).getCell(1);
  titleCell.value = title.headline;
  paint(titleCell, {
    font: { bold: true, size: TITLE, color: { argb: COLOR.dark } },
    alignment: { horizontal: 'left', wrapText: true },
  });
  sheet.getRow(1).height = 28;

  sheet.mergeCells(2, 1, 2, colCount);
  const subCell = sheet.getRow(2).getCell(1);
  subCell.value = title.subtitle;
  paint(subCell, {
    font: { size: BODY, color: { argb: COLOR.muted } },
    alignment: { horizontal: 'left', wrapText: true },
  });
  sheet.getRow(2).height = 22;

  sheet.views = [{ state: 'frozen', ySplit: headerRow }];
}

function paintHeaderRow(sheet: ExcelJS.Worksheet, rowIndex: number, labels: string[]) {
  labels.forEach((label, idx) => {
    const cell = sheet.getRow(rowIndex).getCell(idx + 1);
    cell.value = label;
    paint(cell, {
      font: { bold: true, color: { argb: COLOR.white }, size: HEADER },
      fill: COLOR.dark,
      alignment: { horizontal: 'center' },
    });
  });
  sheet.getRow(rowIndex).height = 24;
}

function assignmentStatus(confirmed: number | null | undefined, suggested: boolean): string {
  if (confirmed != null) return 'Đã chốt';
  if (suggested) return 'Gợi ý';
  return 'Chưa có người';
}

export type ScheduleXlsxOverview = {
  leadLabel: string;
  customerName: string;
  versionLabel: string;
};

function sheetTitle(overview: ScheduleXlsxOverview, summary: PlanProposalSummary): SheetTitle {
  const client = (overview.customerName || overview.leadLabel || '').trim();
  const headline = `TIẾN ĐỘ TRIỂN KHAI – ${client}`;
  const start = formatScheduleDateTime(summary.planned_start_at);
  const end = formatScheduleDateTime(summary.planned_end_at);
  const subtitle = `Bắt đầu ${start} · Xong dự kiến ${end}`;
  return { headline, subtitle };
}

function buildOverviewSheet(
  wb: ExcelJS.Workbook,
  overview: ScheduleXlsxOverview,
  summary: PlanProposalSummary,
  bundle: ScheduleExportBundle,
  title: SheetTitle,
) {
  const sheet = wb.addWorksheet('Tổng quan');
  sheet.getColumn(1).width = 28;
  sheet.getColumn(2).width = 48;
  applyTitleBlock(sheet, title, 0, 2);

  const daysWithWork = bundle.dailyBlocks.filter((block) => block.lines.length > 0 && block.dayHours > 0).length;
  const peopleLines = (summary.people_by_role ?? [])
    .map((item) => `${item.role_label}: ${item.count}${item.unassigned_count ? ` (+${item.unassigned_count} chưa có)` : ''}`)
    .join('\n');

  const rows: Array<[string, string]> = [
    ['Khách hàng', `${overview.leadLabel} — ${overview.customerName}`],
    ['Phiên bản kế hoạch', overview.versionLabel],
    ['Bắt đầu', formatScheduleDateTime(summary.planned_start_at)],
    ['Xong dự kiến', formatScheduleDateTime(summary.planned_end_at)],
    ['Số việc', String(summary.task_count)],
    ['Tổng giờ', new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(bundle.totalHours)],
    ['Số ngày làm việc', String(daysWithWork)],
    ['Nhân sự theo vai trò', peopleLines || '—'],
    ['Giờ làm việc', bundle.workingHoursLabel],
  ];
  rows.forEach(([label, value], idx) => {
    const row = sheet.getRow(idx + 3);
    paint(row.getCell(1), { font: { bold: true, color: { argb: COLOR.textDark } } });
    paint(row.getCell(2), { font: { color: { argb: COLOR.textDark } }, alignment: { wrapText: true } });
    row.getCell(1).value = label;
    row.getCell(2).value = value;
    row.height = 22;
  });
}

function buildTaskListSheet(
  wb: ExcelJS.Workbook,
  proposalRows: PlanProposalComputedRow[],
  rowMeta: Map<string, ScheduleExportRowMeta>,
  nameByStaffId: Map<number, string>,
  title: SheetTitle,
) {
  const sheet = wb.addWorksheet('Danh sách việc');
  const headers = [
    'Mã',
    'Tên việc',
    'Dịch vụ',
    'Người làm',
    'Trạng thái phân công',
    'Giờ',
    'Làm sau việc',
    'Bắt đầu',
    'Hạn',
  ];
  const headerRow = 3;
  applyTitleBlock(sheet, title, headerRow, headers.length);
  paintHeaderRow(sheet, headerRow, headers);
  const widths = [14, 55, 12, 26, 22, 8, 18, 22, 22];
  widths.forEach((w, i) => {
    sheet.getColumn(i + 1).width = w;
  });

  const sorted = [...proposalRows].sort((a, b) => {
    const ta = a.scheduled_start_at ? new Date(a.scheduled_start_at).getTime() : 0;
    const tb = b.scheduled_start_at ? new Date(b.scheduled_start_at).getTime() : 0;
    if (ta !== tb) return ta - tb;
    const ma = rowMeta.get(a.key)?.item_code ?? '';
    const mb = rowMeta.get(b.key)?.item_code ?? '';
    return ma.localeCompare(mb, 'vi');
  });

  let rowIndex = headerRow + 1;
  for (const row of sorted) {
    const meta = rowMeta.get(row.key);
    if (!meta) continue;
    const confirmedId = meta.assignee_staff_id;
    const suggested = row.suggested_slots[0];
    let person = 'Chưa có người';
    let isSuggested = false;
    if (confirmedId != null) {
      person = nameByStaffId.get(confirmedId) ?? 'Chưa có người';
    } else if (suggested) {
      person = suggested.name;
      isSuggested = true;
    }
    const data: Array<string | number> = [
      meta.item_code ?? '—',
      meta.title,
      formatImplServiceGroup(meta.group_code, meta.group_name),
      person,
      assignmentStatus(confirmedId, isSuggested),
      row.planned_hours,
      meta.predecessor_codes.join(', ') || '—',
      formatScheduleDateTime(row.scheduled_start_at),
      formatScheduleDateTime(row.scheduled_due_at),
    ];
    const r = sheet.getRow(rowIndex);
    r.height = 22;
    data.forEach((value, col) => {
      const cell = r.getCell(col + 1);
      cell.value = value;
      paint(cell, {
        font: { color: { argb: COLOR.textDark } },
        numFmt: col === 5 ? HOUR_FMT : undefined,
      });
    });
    rowIndex += 1;
  }
}

function buildDailySheet(wb: ExcelJS.Workbook, blocks: DailyScheduleBlock[], title: SheetTitle) {
  const sheet = wb.addWorksheet('Tiến độ theo ngày');
  const headers = ['Người', 'Việc', 'Thời gian', 'Số giờ', 'Việc đạt', 'Ghi chú'];
  const headerRow = 3;
  applyTitleBlock(sheet, title, headerRow, headers.length);
  paintHeaderRow(sheet, headerRow, headers);
  const widths = [26, 55, 22, 12, 12, 10];
  widths.forEach((w, i) => {
    sheet.getColumn(i + 1).width = w;
  });

  let rowIndex = headerRow + 1;
  for (const block of blocks) {
    if (!block.lines.length && block.dayHours <= 0) continue;
    const group = sheet.getRow(rowIndex);
    sheet.mergeCells(rowIndex, 1, rowIndex, headers.length);
    const groupCell = group.getCell(1);
    groupCell.value = `${block.dayLabel} — ${formatHoursVi(block.dayHours)} giờ — dự án đạt ${Math.round(block.cumulativeProjectPct)}%`;
    paint(groupCell, {
      font: { bold: true, color: { argb: COLOR.textDark }, size: BODY },
      fill: COLOR.light,
      alignment: { horizontal: 'left' },
    });
    group.height = 24;
    rowIndex += 1;

    for (const line of block.lines) {
      const row = sheet.getRow(rowIndex);
      row.getCell(1).value = line.person;
      row.getCell(2).value = `${line.taskCode} — ${line.taskTitle}`;
      row.getCell(3).value = `${line.fromTime}–${line.toTime}`;
      row.getCell(4).value = line.hours;
      row.getCell(5).value = line.cumulativeTaskPct / 100;
      row.getCell(6).value = line.taskFinishesToday ? '✓ Xong' : '';
      for (let c = 1; c <= headers.length; c += 1) {
        paint(row.getCell(c), {
          font: { color: { argb: COLOR.textDark } },
          numFmt: c === 4 ? HOUR_FMT : c === 5 ? PCT_FMT : undefined,
        });
      }
      row.height = 22;
      rowIndex += 1;
    }
  }
}

function buildGanttSheet(wb: ExcelJS.Workbook, bundle: ScheduleExportBundle, title: SheetTitle) {
  const sheet = wb.addWorksheet('Gantt');
  const days = bundle.ganttDays;
  const taskKeys = [...bundle.rowMetaByKey.keys()];
  const placementsByKey = new Map<string, typeof bundle.placements>();
  for (const item of bundle.placements) {
    const list = placementsByKey.get(item.rowKey) ?? [];
    list.push(item);
    placementsByKey.set(item.rowKey, list);
  }

  const headerRow = 3;
  const colCount = days.length + 1;
  applyTitleBlock(sheet, title, headerRow, colCount);

  const header = sheet.getRow(headerRow);
  paint(header.getCell(1), {
    font: { bold: true, color: { argb: COLOR.white }, size: HEADER },
    fill: COLOR.dark,
    alignment: { horizontal: 'left' },
  });
  header.getCell(1).value = 'Việc';
  days.forEach((ymd, idx) => {
    const cell = header.getCell(idx + 2);
    cell.value = ganttDayHeader(ymd);
    paint(cell, {
      font: { bold: true, color: { argb: COLOR.white }, size: HEADER },
      fill: COLOR.dark,
      alignment: { horizontal: 'center' },
    });
  });
  header.height = 24;
  sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: headerRow }];
  sheet.getColumn(1).width = 40;
  days.forEach((_, idx) => {
    sheet.getColumn(idx + 2).width = 10;
  });

  let rowIndex = headerRow + 1;
  for (const key of taskKeys) {
    const meta = bundle.rowMetaByKey.get(key);
    if (!meta) continue;
    const row = sheet.getRow(rowIndex);
    row.getCell(1).value = `${meta.item_code ?? '—'} – ${meta.title}`;
    paint(row.getCell(1), {
      font: { color: { argb: COLOR.textDark } },
      alignment: { wrapText: true, vertical: 'top' },
    });
    row.height = 22;
    const items = placementsByKey.get(key) ?? [];
    const hoursByDay = new Map<string, number>();
    for (const placement of items) {
      const map = ganttHoursByDay(placement, bundle.cal);
      for (const [ymd, hours] of map) {
        hoursByDay.set(ymd, (hoursByDay.get(ymd) ?? 0) + hours);
      }
    }
    days.forEach((ymd, idx) => {
      const hours = hoursByDay.get(ymd);
      const cell = row.getCell(idx + 2);
      if (hours && hours > 0) {
        cell.value = hours;
        paint(cell, {
          font: { bold: true, color: { argb: COLOR.white }, size: BODY },
          fill: COLOR.mid,
          alignment: { horizontal: 'center' },
          numFmt: HOUR_FMT,
        });
      } else {
        paint(cell, { font: { color: { argb: COLOR.textDark } } });
      }
    });
    rowIndex += 1;
  }
}

export async function renderImplPlanScheduleXlsx(input: {
  overview: ScheduleXlsxOverview;
  proposalRows: PlanProposalComputedRow[];
  summary: PlanProposalSummary;
  bundle: ScheduleExportBundle;
  nameByStaffId: Map<number, string>;
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PTT CRM';
  const title = sheetTitle(input.overview, input.summary);
  buildOverviewSheet(wb, input.overview, input.summary, input.bundle, title);
  buildTaskListSheet(wb, input.proposalRows, input.bundle.rowMetaByKey, input.nameByStaffId, title);
  buildDailySheet(wb, input.bundle.dailyBlocks, title);
  buildGanttSheet(wb, input.bundle, title);
  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}