import JSZip from 'jszip';

/**
 * Fills the monthly report template by editing the sheet XML inside the xlsx zip.
 * The workbook is never loaded into exceljs, because exceljs drops the charts when it saves.
 * charts, drawings, rels and [Content_Types].xml are copied through byte for byte.
 */

export type Scalar = string | number | Date | null | undefined;

export interface FieldMapColumn {
  col: string;
  key: string;
  header: string;
}

export interface FieldMapField {
  name: string;
  sheet: string;
  ref: string;
  type: 'cell' | 'table';
  columns: FieldMapColumn[];
  source: string;
  requires_approval: boolean;
  empty_text: string;
  max_rows: number | null;
  formula_columns: string[];
  description: string;
}

export interface FieldMap {
  template: string;
  empty_text: string;
  not_approved_text: string;
  fields: FieldMapField[];
}

export interface CellValue {
  cell: Scalar;
  notApproved?: boolean;
}

export interface TableValue {
  rows: Array<Record<string, Scalar>>;
  /** Rows that exist in CRM. When larger than max_rows the table is cut and a note is written. */
  totalRows?: number;
  /** An empty optional table writes nothing instead of the empty text. */
  optional?: boolean;
  notApproved?: boolean;
}

export type FieldValue = CellValue | TableValue;
export type FieldValues = Record<string, FieldValue>;

export interface FillStats {
  written: number;
  skippedFormula: number;
  emptyText: number;
  notApproved: number;
  truncated: string[];
}

const ICT_OFFSET_MS = 7 * 3600 * 1000;
const TEXT_KEYS = new Set(['url', 'query_or_page', 'issue_code', 'prompt', 'ref_code', 'change', 'task', 'summary_line', 'comment_line', 'client_support_item', 'date']);

export function colToNum(col: string): number {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function numToCol(num: number): string {
  let out = '';
  let n = num;
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

interface Range {
  c1: number;
  r1: number;
  c2: number;
  r2: number;
}

export function parseRange(ref: string): Range {
  const match = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(ref.trim());
  if (!match) throw new Error(`bad_ref ${ref}`);
  const c1 = colToNum(match[1]);
  const r1 = Number(match[2]);
  return { c1, r1, c2: match[3] ? colToNum(match[3]) : c1, r2: match[4] ? Number(match[4]) : r1 };
}

/** "F6:F10 (text)", "F23 (—)", "B (text)" → predicate telling whether (col,row) is a formula cell that must stay untouched. */
export function formulaSkipper(entries: string[]): (col: number, row: number) => boolean {
  const rules: Array<{ c1: number; c2: number; r1: number | null; r2: number | null }> = [];
  for (const entry of entries) {
    const match = /^\s*([A-Z]+)(\d+)?(?::([A-Z]+)(\d+))?/.exec(entry);
    if (!match) continue;
    const c1 = colToNum(match[1]);
    const c2 = match[3] ? colToNum(match[3]) : c1;
    const r1 = match[2] ? Number(match[2]) : null;
    const r2 = match[4] ? Number(match[4]) : r1;
    rules.push({ c1, c2, r1, r2 });
  }
  return (col, row) => rules.some((r) => col >= r.c1 && col <= r.c2 && (r.r1 == null || (row >= r.r1 && row <= (r.r2 as number))));
}

export function xmlEscape(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function xmlUnescape(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function excelSerial(date: Date): number {
  return Math.round(((date.getTime() + ICT_OFFSET_MS) / 86400000 + 25569) * 1e6) / 1e6;
}

interface CellNode {
  ref: string;
  col: number;
  attrs: Record<string, string>;
  xml: string;
  modified: boolean;
}

interface RowNode {
  num: number;
  attrs: string;
  cells: CellNode[];
  modified: boolean;
}

function parseAttrs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

class SheetModel {
  private head = '';
  private tail = '';
  private rows = new Map<number, RowNode>();
  private empty = false;
  dirty = false;

  constructor(xml: string) {
    const match = /<sheetData(?:\s[^>]*)?>([\s\S]*?)<\/sheetData>|<sheetData\s*\/>/.exec(xml);
    if (!match) throw new Error('sheet_data_missing');
    this.head = xml.slice(0, match.index);
    this.tail = xml.slice(match.index + match[0].length);
    this.empty = match[1] == null;
    for (const rm of (match[1] ?? '').matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const attrs = rm[1];
      const num = Number(parseAttrs(attrs).r);
      const cells: CellNode[] = [];
      for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const cellAttrs = parseAttrs(cm[1]);
        const ref = cellAttrs.r;
        cells.push({ ref, col: colToNum(/^[A-Z]+/.exec(ref)![0]), attrs: cellAttrs, xml: cm[0], modified: false });
      }
      this.rows.set(num, { num, attrs, cells, modified: false });
    }
  }

  getCell(ref: string): CellNode | undefined {
    const match = /^([A-Z]+)(\d+)$/.exec(ref)!;
    return this.rows.get(Number(match[2]))?.cells.find((c) => c.ref === ref);
  }

  isFormula(ref: string): boolean {
    const cell = this.getCell(ref);
    return cell ? /<f[\s>/]/.test(cell.xml) : false;
  }

  /** Replaces or inserts a cell. The style attribute of an existing cell is kept. Rows and cells stay in order. */
  setValue(ref: string, value: string | number): void {
    const match = /^([A-Z]+)(\d+)$/.exec(ref)!;
    const col = colToNum(match[1]);
    const rowNum = Number(match[2]);
    let row = this.rows.get(rowNum);
    if (!row) {
      row = { num: rowNum, attrs: ` r="${rowNum}"`, cells: [], modified: true };
      this.rows.set(rowNum, row);
    }
    const existing = row.cells.find((c) => c.ref === ref);
    const style = existing?.attrs.s;
    const styleAttr = style != null ? ` s="${style}"` : '';
    const xml = typeof value === 'number'
      ? `<c r="${ref}"${styleAttr}><v>${Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(15)))}</v></c>`
      : `<c r="${ref}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value.slice(0, 32767))}</t></is></c>`;
    const node: CellNode = { ref, col, attrs: { r: ref, ...(style != null ? { s: style } : {}) }, xml, modified: true };
    if (existing) row.cells[row.cells.indexOf(existing)] = node;
    else {
      const at = row.cells.findIndex((c) => c.col > col);
      if (at < 0) row.cells.push(node);
      else row.cells.splice(at, 0, node);
    }
    row.modified = true;
    this.dirty = true;
  }

  /** Marks a row hidden, creating an empty row element when the template has none. Cells and style stay as they are. */
  hideRow(rowNum: number): void {
    let row = this.rows.get(rowNum);
    if (!row) {
      row = { num: rowNum, attrs: ` r="${rowNum}"`, cells: [], modified: false };
      this.rows.set(rowNum, row);
    }
    row.attrs = `${row.attrs.replace(/\shidden="[^"]*"/, '')} hidden="1"`;
    this.dirty = true;
  }

  cloneRow(from: number, to: number): void {
    const source = this.rows.get(from);
    if (!source) return;
    const cells = source.cells.map((cell) => {
      const ref = cell.ref.replace(/\d+$/, String(to));
      const xml = cell.xml
        .replace(new RegExp(`r="${cell.ref}"`, 'g'), `r="${ref}"`)
        .replace(new RegExp(`([A-Z]+)${from}(?!\\d)`, 'g'), `$1${to}`);
      return { ref, col: cell.col, attrs: { ...cell.attrs, r: ref }, xml, modified: true };
    });
    const attrs = source.attrs.replace(new RegExp(`r="${from}"`), `r="${to}"`);
    this.rows.set(to, { num: to, attrs, cells, modified: true });
    this.dirty = true;
  }

  expandTable(lastRow: number, extra: number): void {
    for (let i = 1; i <= extra; i += 1) this.cloneRow(lastRow, lastRow + i);
  }

  rewriteFormula(ref: string, formula: string): void {
    const cell = this.getCell(ref);
    if (!cell) return;
    cell.xml = cell.xml.replace(/<f[^>]*>[\s\S]*?<\/f>/, `<f>${formula}</f>`);
    cell.modified = true;
    const row = this.rows.get(Number(/\d+$/.exec(ref)![0]));
    if (row) row.modified = true;
    this.dirty = true;
  }

  replaceInFormulas(from: string, to: string): void {
    for (const row of this.rows.values()) {
      for (const cell of row.cells) {
        if (!/<f[\s>/]/.test(cell.xml) || !cell.xml.includes(from)) continue;
        cell.xml = cell.xml.split(from).join(to);
        cell.modified = true;
        row.modified = true;
        this.dirty = true;
      }
    }
  }

  setDimension(ref: string): void {
    this.head = this.head.replace(/<dimension\b[^>]*\/?>/, `<dimension ref="${ref}"/>`);
    this.dirty = true;
  }

  setNumber(ref: string, value: number): void {
    this.setValue(ref, value);
  }

  serialize(): string {
    const rows = [...this.rows.values()].sort((a, b) => a.num - b.num);
    const body = rows
      .map((row) => {
        const attrs = row.modified ? row.attrs.replace(/\sspans="[^"]*"/, '') : row.attrs;
        if (!row.cells.length) return `<row${attrs}/>`;
        return `<row${attrs}>${row.cells.map((c) => c.xml).join('')}</row>`;
      })
      .join('');
    if (!rows.length && this.empty) return `${this.head}<sheetData/>${this.tail}`;
    return `${this.head}<sheetData>${body}</sheetData>${this.tail}`;
  }
}

function isNoteLike(value: Scalar): value is string | number | Date {
  if (value == null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  return true;
}

function toCellValue(value: string | number | Date): string | number {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : excelSerial(value);
  return value;
}

/** Tables whose unused rows are hidden after filling. */
export const HIDE_EMPTY_ROWS = new Set(['t_cwv']);

/** Issue and GEO tables grow past the template region so every CRM row is written. */
export const EXPANDABLE_TABLES = new Set(['t_issues', 't_geo']);

export function anchorColumn(field: FieldMapField): FieldMapColumn {
  return (
    field.columns.find((c) => TEXT_KEYS.has(c.key))
    ?? field.columns.find((c) => c.key === 'note')
    ?? field.columns[0]
  );
}

export function resolveSheets(workbookXml: string, relsXml: string): Map<string, string> {
  const rels = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
    const a = parseAttrs(m[1]);
    if (a.Id && a.Target) rels.set(a.Id, a.Target);
  }
  const out = new Map<string, string>();
  for (const m of workbookXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const a = parseAttrs(m[1]);
    const rid = a['r:id'];
    if (!a.name || !rid || !rels.has(rid)) continue;
    const target = rels.get(rid) as string;
    out.set(xmlUnescape(a.name), target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  }
  return out;
}

export async function fillSeoReportTemplate(
  template: Buffer,
  fieldMap: FieldMap,
  values: FieldValues,
): Promise<{ buffer: Buffer; stats: FillStats }> {
  const zip = await JSZip.loadAsync(template);
  const workbookFile = zip.file('xl/workbook.xml');
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');
  if (!workbookFile || !relsFile) throw new Error('template_invalid');
  let workbookXml = await workbookFile.async('string');
  const relsXml = await relsFile.async('string');
  const sheets = resolveSheets(workbookXml, relsXml);
  const models = new Map<string, SheetModel>();
  const stats: FillStats = { written: 0, skippedFormula: 0, emptyText: 0, notApproved: 0, truncated: [] };

  const modelFor = async (sheetName: string): Promise<SheetModel> => {
    const path = sheets.get(sheetName);
    if (!path) throw new Error(`sheet_not_found ${sheetName}`);
    const cached = models.get(path);
    if (cached) return cached;
    const file = zip.file(path);
    if (!file) throw new Error(`sheet_file_missing ${path}`);
    const model = new SheetModel(await file.async('string'));
    models.set(path, model);
    return model;
  };

  for (const field of fieldMap.fields) {
    const value = values[field.name];
    if (!value) continue;
    const sheet = await modelFor(field.sheet);
    const range = parseRange(field.ref);
    const skip = formulaSkipper(field.formula_columns);
    const writable = (col: number, row: number, ref: string): boolean => {
      if (skip(col, row) || sheet.isFormula(ref)) {
        stats.skippedFormula += 1;
        return false;
      }
      return true;
    };
    const put = (col: number, row: number, content: string | number): boolean => {
      const ref = `${numToCol(col)}${row}`;
      if (!writable(col, row, ref)) return false;
      sheet.setValue(ref, content);
      stats.written += 1;
      return true;
    };

    if (field.type === 'cell') {
      const cell = value as CellValue;
      if (cell.notApproved) {
        if (put(range.c1, range.r1, fieldMap.not_approved_text)) stats.notApproved += 1;
      } else if (isNoteLike(cell.cell)) {
        put(range.c1, range.r1, toCellValue(cell.cell));
      } else if (put(range.c1, range.r1, field.empty_text || fieldMap.empty_text)) {
        stats.emptyText += 1;
      }
      continue;
    }

    const table = value as TableValue;
    let height = range.r2 - range.r1 + 1;
    if (EXPANDABLE_TABLES.has(field.name) && table.rows.length > height) {
      const extra = table.rows.length - height;
      const oldEnd = range.r2;
      sheet.expandTable(range.r2, extra);
      range.r2 += extra;
      height = table.rows.length;
      sheet.replaceInFormulas(`$${oldEnd}`, `$${range.r2}`);
      sheet.setDimension(`${numToCol(range.c1) === 'A' ? 'A' : 'A'}1:${numToCol(range.c2)}${range.r2}`);
      workbookXml = workbookXml.replace(
        new RegExp(`(!\\$[A-Z]+\\$${range.r1}:\\$[A-Z]+\\$)${oldEnd}`, 'g'),
        `$1${range.r2}`,
      );
      if (field.name === 't_issues') {
        for (let i = 0; i < table.rows.length; i += 1) sheet.setNumber(`A${range.r1 + i}`, i + 1);
      }
    }
    const cap = EXPANDABLE_TABLES.has(field.name)
      ? Math.max(height, table.rows.length)
      : Math.min(field.max_rows ?? height, height);
    const colNum = (c: FieldMapColumn) => colToNum(c.col);
    const anchor = anchorColumn(field);
    const writeAnchor = (text: string): boolean => {
      for (let i = 0; i < cap; i += 1) {
        if (put(colNum(anchor), range.r1 + i, text)) return true;
      }
      return false;
    };

    if (table.notApproved) {
      if (writeAnchor(fieldMap.not_approved_text)) stats.notApproved += 1;
      continue;
    }
    const rows = table.rows.slice(0, cap);
    const anyValue = rows.some((r) => field.columns.some((c) => isNoteLike(r[c.key])));
    if (HIDE_EMPTY_ROWS.has(field.name)) {
      // Charts on this table plot visible cells only; hiding unused rows keeps a few URLs from being squeezed.
      for (let r = range.r1 + Math.max(anyValue ? rows.length : 0, 1); r <= range.r2; r += 1) sheet.hideRow(r);
    }
    if (!anyValue) {
      if (!table.optional && writeAnchor(field.empty_text || fieldMap.empty_text)) stats.emptyText += 1;
      continue;
    }
    rows.forEach((row, i) => {
      for (const column of field.columns) {
        const cell = row[column.key];
        if (isNoteLike(cell)) put(colNum(column), range.r1 + i, toCellValue(cell));
      }
    });
    const total = table.totalRows ?? table.rows.length;
    const noteColumn = field.columns.find((c) => c.key === 'note');
    if (!EXPANDABLE_TABLES.has(field.name) && total > cap && noteColumn) {
      put(colNum(noteColumn), range.r1 + Math.min(cap, rows.length || cap) - 1, `Đã cắt bớt: hiển thị ${cap}/${total} dòng`);
      stats.truncated.push(field.name);
    } else if (!EXPANDABLE_TABLES.has(field.name) && total > cap) {
      stats.truncated.push(field.name);
    }
  }

  for (const [path, model] of models) {
    if (model.dirty) zip.file(path, model.serialize(), { createFolders: false });
  }

  // Recalculate every formula when the file is opened.
  if (/<calcPr\b[^>]*>/.test(workbookXml)) {
    workbookXml = workbookXml.replace(/<calcPr\b([^>]*?)(\/?)>/, (_all, attrs: string, close: string) => {
      const cleaned = attrs.replace(/\sfullCalcOnLoad="[^"]*"/, '');
      return `<calcPr${cleaned} fullCalcOnLoad="1"${close}>`;
    });
  } else {
    workbookXml = workbookXml.replace('</workbook>', '<calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>');
  }
  zip.file('xl/workbook.xml', workbookXml, { createFolders: false });

  // A stale calcChain makes Excel report corruption once formulas are recalculated.
  if (zip.file('xl/calcChain.xml')) {
    zip.remove('xl/calcChain.xml');
    const types = zip.file('[Content_Types].xml');
    if (types) {
      const text = (await types.async('string')).replace(/<Override\b[^>]*calcChain[^>]*\/>/g, '');
      zip.file('[Content_Types].xml', text, { createFolders: false });
    }
    const rels = (await relsFile.async('string')).replace(/<Relationship\b[^>]*calcChain[^>]*\/>/g, '');
    zip.file('xl/_rels/workbook.xml.rels', rels, { createFolders: false });
  }

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer, stats };
}
