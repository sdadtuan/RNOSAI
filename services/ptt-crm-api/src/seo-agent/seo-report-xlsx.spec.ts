import { createHash } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import JSZip from 'jszip';
import { buildFieldValues } from './seo-monthly-report.fields';
import { emptySnapshot, simulatedSections, simulatedSnapshot } from './seo-monthly-report.fixtures';
import { FieldMap, FieldValues, TableValue, fillSeoReportTemplate, resolveSheets, xmlEscape } from './seo-report-xlsx';

const DIR = join(__dirname, '../assets/seo-report');
const template = readFileSync(join(DIR, 'seo-report-template.xlsx'));
const fieldMap = JSON.parse(readFileSync(join(DIR, 'field-map.json'), 'utf8')) as FieldMap;
const ctx = { preparedBy: 'Nhân viên A', generatedAt: new Date('2026-12-01T03:00:00Z') };
const approved = { kind: 'approved' as const, itemId: 'x', version: 2, sections: simulatedSections(), snapshotHash: 'h' };

async function open(buffer: Buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const workbook = await zip.file('xl/workbook.xml')!.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  return { zip, workbook, sheets: resolveSheets(workbook, rels) };
}

function cellXml(sheet: string, ref: string): string | null {
  const match = new RegExp(`<c r="${ref}"(?:[^>]*?/>|[^>]*?>[\\s\\S]*?</c>)`).exec(sheet);
  return match ? match[0] : null;
}

function formulaOf(sheet: string, ref: string): string {
  const xml = cellXml(sheet, ref) ?? '';
  const match = /<f[^>]*>([^<]*)<\/f>/.exec(xml);
  return match ? match[1] : '';
}

function formulaCells(sheet: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of sheet.matchAll(/<c r="([A-Z]+\d+)"[^>]*?>(?:(?!<\/c>)[\s\S])*?<f[\s>/][\s\S]*?<\/c>/g)) out.set(m[1], m[0]);
  return out;
}

function rowTag(sheet: string, row: number): string | null {
  const match = new RegExp(`<row\\b[^>]*\\br="${row}"[^>]*?/?>`).exec(sheet);
  return match ? match[0] : null;
}

async function formulaCount(buffer: Buffer): Promise<number> {
  const { zip, sheets } = await open(buffer);
  let n = 0;
  for (const path of sheets.values()) n += ((await zip.file(path)!.async('string')).match(/<f[\s>]/g) ?? []).length;
  return n;
}

describe('seo report template files', () => {
  it('are the exact files the user supplied', () => {
    expect(createHash('sha256').update(template).digest('hex')).toBe('27690a15e97a7cbe199186f6a31b628a405cbe15344f0ffc97e333750103c8ee');
    expect(createHash('sha256').update(readFileSync(join(DIR, 'field-map.json'))).digest('hex')).toBe('4eb863729c877ce671296eb75b04d88c676a7671ce3d380d9cb203fe40bd5060');
  });

  it('every field of the map is a defined name of the workbook, and buildFieldValues supplies every field', async () => {
    const { workbook } = await open(template);
    const names = new Set([...workbook.matchAll(/<definedName\b[^>]*name="([^"]+)"/g)].map((m) => m[1]));
    for (const field of fieldMap.fields) expect(names.has(field.name)).toBe(true);
    const values = buildFieldValues(simulatedSnapshot(), approved, ctx);
    for (const field of fieldMap.fields) expect(values[field.name]).toBeDefined();
    expect(Object.keys(values).filter((k) => !fieldMap.fields.some((f) => f.name === k))).toEqual([]);
  });
});

describe('fillSeoReportTemplate', () => {
  let filled: Awaited<ReturnType<typeof fillSeoReportTemplate>>;
  let original: Awaited<ReturnType<typeof open>>;
  let result: Awaited<ReturnType<typeof open>>;

  beforeAll(async () => {
    filled = await fillSeoReportTemplate(template, fieldMap, buildFieldValues(simulatedSnapshot(), approved, ctx));
    original = await open(template);
    result = await open(filled.buffer);
  });

  it('keeps all 8 charts, drawings, rels and content types byte for byte', async () => {
    const charts = Object.keys(result.zip.files).filter((n) => /^xl\/charts\/chart\d+\.xml$/.test(n));
    expect(charts).toHaveLength(8);
    const touched = new Set([...result.sheets.values(), 'xl/workbook.xml']);
    for (const name of Object.keys(original.zip.files)) {
      if (original.zip.files[name].dir || touched.has(name)) continue;
      const before = await original.zip.file(name)!.async('nodebuffer');
      const after = await result.zip.file(name)!.async('nodebuffer');
      expect(after.equals(before)).toBe(true);
    }
    expect(Object.keys(result.zip.files).sort()).toEqual(Object.keys(original.zip.files).sort());
  });

  it('never rewrites a formula cell', async () => {
    let checked = 0;
    for (const [name, path] of original.sheets) {
      const before = formulaCells(await original.zip.file(path)!.async('string'));
      const after = await result.zip.file(path)!.async('string');
      for (const [ref, xml] of before) {
        expect({ name, ref, xml: cellXml(after, ref) }).toEqual({ name, ref, xml });
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it('skips F6:F10 and F23 even when a target is supplied for them', async () => {
    const rows = Array.from({ length: 20 }, () => ({ target: 999 }));
    const out = await fillSeoReportTemplate(template, fieldMap, { t_kpi: { rows } });
    const { zip, sheets } = await open(out.buffer);
    const path = sheets.get('KPI & Mục tiêu')!;
    const xml = await zip.file(path)!.async('string');
    const before = await original.zip.file(path)!.async('string');
    for (const ref of ['F6', 'F7', 'F8', 'F9', 'F10', 'F23']) {
      if (ref !== 'F23') expect(cellXml(before, ref)).toMatch(/<f[\s>]/);
      expect(cellXml(xml, ref)).toBe(cellXml(before, ref));
    }
    expect(cellXml(xml, 'F11')).toContain('<v>999</v>');
    expect(cellXml(xml, 'F24')).toContain('<v>999</v>');
    expect(out.stats.skippedFormula).toBeGreaterThanOrEqual(6);
  });

  it('keeps rows and cells in order', async () => {
    for (const path of result.sheets.values()) {
      const xml = await result.zip.file(path)!.async('string');
      const rows = [...xml.matchAll(/<row\b[^>]*?\br="(\d+)"/g)].map((m) => Number(m[1]));
      expect(rows).toEqual([...rows].sort((a, b) => a - b));
      for (const row of xml.matchAll(/<row\b[^>]*?>([\s\S]*?)<\/row>/g)) {
        const cols = [...row[1].matchAll(/<c r="([A-Z]+)\d+"/g)].map((m) => m[1].length * 1000 + [...m[1]].reduce((s, ch) => s * 30 + ch.charCodeAt(0), 0));
        expect(cols).toEqual([...cols].sort((a, b) => a - b));
      }
    }
  });

  it('writes text as inlineStr and sets fullCalcOnLoad', async () => {
    const sheet1 = await result.zip.file(result.sheets.get('Bìa & Tổng quan')!)!.async('string');
    expect(cellXml(sheet1, 'C6')).toContain('t="inlineStr"');
    expect(cellXml(sheet1, 'C6')).toContain('Công ty Mẫu &lt;Test&gt; &amp; Bạn');
    expect(cellXml(sheet1, 'C8')).toContain('<v>2026</v>');
    expect(result.workbook).toMatch(/<calcPr\b[^>]*fullCalcOnLoad="1"/);
    expect(result.zip.file('xl/calcChain.xml')).toBeNull();
  });

  it('keeps the style attribute of cells it replaces', async () => {
    const path = original.sheets.get('Bìa & Tổng quan')!;
    const before = cellXml(await original.zip.file(path)!.async('string'), 'C6')!;
    const style = /\ss="(\d+)"/.exec(before)?.[1];
    expect(style).toBeDefined();
    expect(cellXml(await result.zip.file(path)!.async('string'), 'C6')).toContain(`s="${style}"`);
  });

  it('writes CWV rows and the GSC daily clicks only for the days of the month', async () => {
    const cwv = await result.zip.file(result.sheets.get('Core Web Vitals')!)!.async('string');
    expect(cellXml(cwv, 'B15')).toContain('https://example.vn/');
    expect(cellXml(cwv, 'C15')).toContain('Mobile');
    const gsc = await result.zip.file(result.sheets.get('Search Console theo ngày')!)!.async('string');
    expect(cellXml(gsc, 'C7')).toMatch(/<v>\d+<\/v>/);
    expect(cellXml(gsc, 'C36')).toMatch(/<v>\d+<\/v>/);
    expect(cellXml(gsc, 'C37') ?? '').not.toContain('<v>');
  });

  it('prints the GSC windows beside the top tables', async () => {
    const top = await result.zip.file(result.sheets.get('Top truy vấn & Top trang')!)!.async('string');
    expect(cellXml(top, 'K7')).toContain('01/11/2026–07/11/2026');
    expect(cellXml(top, 'K21')).toContain('08/11/2026–14/11/2026');
  });
});

describe('fillSeoReportTemplate without data', () => {
  it('writes the empty text and the not-approved text, no invented numbers', async () => {
    const values = buildFieldValues(emptySnapshot(), { kind: 'none' }, ctx);
    const out = await fillSeoReportTemplate(template, fieldMap, values);
    const { zip, sheets } = await open(out.buffer);
    const cover = await zip.file(sheets.get('Bìa & Tổng quan')!)!.async('string');
    expect(cellXml(cover, 'C6')).toContain('Khách trống');
    expect(cellXml(cover, 'C7')).toContain('Chưa có dữ liệu');
    expect(cellXml(cover, 'B35')).toContain('Chưa duyệt');
    const cwv = await zip.file(sheets.get('Core Web Vitals')!)!.async('string');
    expect(cellXml(cwv, 'B15')).toContain('Chưa có dữ liệu');
    expect(cellXml(cwv, 'A67')).toContain('Chưa duyệt');
    const plan = await zip.file(sheets.get('Kế hoạch tháng tới')!)!.async('string');
    expect(cellXml(plan, 'B6')).toContain('Chưa duyệt');
    const gsc = await zip.file(sheets.get('Search Console theo ngày')!)!.async('string');
    expect(cellXml(gsc, 'C7')).toContain('Chưa có dữ liệu');
    expect(out.stats.notApproved).toBeGreaterThan(0);
    expect(out.stats.emptyText).toBeGreaterThan(0);
  });
});

describe('Core Web Vitals table with few URLs', () => {
  const cwvRows = simulatedSnapshot().cwv.length;

  it('hides the unused rows of B15:I44 so the two CWV charts are not squeezed', async () => {
    const out = await fillSeoReportTemplate(template, fieldMap, buildFieldValues(simulatedSnapshot(), approved, ctx));
    const { zip, sheets } = await open(out.buffer);
    const cwv = await zip.file(sheets.get('Core Web Vitals')!)!.async('string');
    expect(cwvRows).toBeGreaterThan(0);
    expect(cwvRows).toBeLessThan(30);
    for (let r = 15; r < 15 + cwvRows; r += 1) expect(rowTag(cwv, r)).not.toContain('hidden=');
    for (let r = 15 + cwvRows; r <= 44; r += 1) expect(rowTag(cwv, r)).toContain('hidden="1"');
    expect(rowTag(cwv, 14)).not.toContain('hidden=');
    expect(rowTag(cwv, 45) ?? '').not.toContain('hidden=');
    expect(rowTag(cwv, 46)).not.toContain('hidden=');
  });

  it('keeps row 15 visible when the table is empty and hides 16 to 44', async () => {
    const out = await fillSeoReportTemplate(template, fieldMap, buildFieldValues(emptySnapshot(), { kind: 'none' }, ctx));
    const { zip, sheets } = await open(out.buffer);
    const cwv = await zip.file(sheets.get('Core Web Vitals')!)!.async('string');
    expect(rowTag(cwv, 15)).not.toContain('hidden=');
    expect(cellXml(cwv, 'B15')).toContain('Chưa có dữ liệu');
    for (let r = 16; r <= 44; r += 1) expect(rowTag(cwv, r)).toContain('hidden="1"');
  });

  it('still keeps 8 charts identical to the template, 518 formulas, fullCalcOnLoad and no calcChain', async () => {
    for (const values of [buildFieldValues(simulatedSnapshot(), approved, ctx), buildFieldValues(emptySnapshot(), { kind: 'none' }, ctx)]) {
      const out = await fillSeoReportTemplate(template, fieldMap, values);
      const before = await JSZip.loadAsync(template);
      const after = await JSZip.loadAsync(out.buffer);
      const charts = Object.keys(after.files).filter((n) => /^xl\/charts\/chart\d+\.xml$/.test(n));
      expect(charts).toHaveLength(8);
      for (const name of charts) {
        expect((await after.file(name)!.async('nodebuffer')).equals(await before.file(name)!.async('nodebuffer'))).toBe(true);
      }
      expect(await formulaCount(template)).toBe(518);
      expect(await formulaCount(out.buffer)).toBe(518);
      expect(await after.file('xl/workbook.xml')!.async('string')).toMatch(/<calcPr\b[^>]*fullCalcOnLoad="1"/);
      expect(after.file('xl/calcChain.xml')).toBeNull();
    }
  });
});

describe('table limits', () => {
  it('still caps Core Web Vitals, and writes every technical issue past the old 60-row region', async () => {
    const urls = Array.from({ length: 35 }, (_, i) => ({ url: `https://x.vn/${i}`, device: 'Mobile', performance: 50 }));
    const issues = Array.from({ length: 70 }, (_, i) => ({ issue_code: `C${i}`, url: `https://x.vn/${i}`, severity: 'low', status: 'Phát hiện', category: 'Kỹ thuật', note: null }));
    const values: FieldValues = {
      t_cwv: { rows: urls, totalRows: 35 } as TableValue,
      t_issues: { rows: issues, totalRows: 70 } as TableValue,
    };
    const out = await fillSeoReportTemplate(template, fieldMap, values);
    expect(out.stats.truncated).toEqual(['t_cwv']);
    const { zip, sheets } = await open(out.buffer);
    const cwv = await zip.file(sheets.get('Core Web Vitals')!)!.async('string');
    expect(cellXml(cwv, 'B44')).toContain('https://x.vn/29');
    expect(cellXml(cwv, 'B45') ?? '').not.toContain('https://x.vn/30');
    const iss = await zip.file(sheets.get('Lỗi kỹ thuật')!)!.async('string');
    expect(cellXml(iss, 'B83')).toContain('C59');
    expect(cellXml(iss, 'B93')).toContain('C69');
    expect(iss).not.toContain('cắt bớt');
    expect(formulaOf(iss, 'C14')).toContain('$D$24:$D$93');
  });
});

describe('cell insertion and escaping on a minimal workbook', () => {
  async function mini(sheetData: string): Promise<{ buffer: Buffer; map: FieldMap }> {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('xl/workbook.xml', '<workbook><sheets><sheet xmlns:r="x" name="S &amp; T" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="1"/></workbook>');
    zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Type="t" Target="/xl/worksheets/sheet1.xml"/></Relationships>');
    zip.file('xl/worksheets/sheet1.xml', `<worksheet><dimension ref="A1"/><sheetData>${sheetData}</sheetData><mergeCells count="0"/></worksheet>`);
    const base = { source: '', requires_approval: false, empty_text: 'Chưa có dữ liệu', max_rows: null, description: '' };
    const map: FieldMap = {
      template: 't', empty_text: 'Chưa có dữ liệu', not_approved_text: 'Chưa duyệt',
      fields: [
        { ...base, name: 'cell_a', sheet: 'S & T', ref: 'C5', type: 'cell', columns: [], formula_columns: [] },
        { ...base, name: 'tbl', sheet: 'S & T', ref: 'B7:D9', type: 'table', columns: [{ col: 'B', key: 'a', header: 'a' }, { col: 'D', key: 'd', header: 'd' }], formula_columns: ['C (x)'] },
      ],
    };
    return { buffer: await zip.generateAsync({ type: 'nodebuffer' }), map };
  }

  it('inserts missing rows and cells in order, keeps s, escapes xml, and ignores formula column C', async () => {
    const { buffer, map } = await mini('<row r="5"><c r="A5" s="3"/><c r="E5" s="4"/></row><row r="9"><c r="C9"><f>1+1</f><v>2</v></c></row>');
    const out = await fillSeoReportTemplate(buffer, map, {
      cell_a: { cell: 'a < b & "c"' },
      tbl: { rows: [{ a: 'x', d: 1.5 }, { a: 'y', d: 2 }, { a: 'z', d: 3 }] },
    });
    const zip = await JSZip.loadAsync(out.buffer);
    const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
    expect(xml).toContain('<row r="5"><c r="A5" s="3"/><c r="C5" t="inlineStr"><is><t xml:space="preserve">a &lt; b &amp; &quot;c&quot;</t></is></c><c r="E5" s="4"/></row>');
    expect(xml.indexOf('<row r="5"')).toBeLessThan(xml.indexOf('<row r="7"'));
    expect(xml.indexOf('<row r="7"')).toBeLessThan(xml.indexOf('<row r="8"'));
    expect(xml.indexOf('<row r="8"')).toBeLessThan(xml.indexOf('<row r="9"'));
    expect(xml).toContain('<c r="B7" t="inlineStr"><is><t xml:space="preserve">x</t></is></c><c r="D7"><v>1.5</v></c>');
    expect(xml).toContain('<c r="C9"><f>1+1</f><v>2</v></c>');
    expect(xml).toContain('<mergeCells count="0"/>');
    expect(xml).not.toContain('<c r="C7"');
    expect(await zip.file('xl/workbook.xml')!.async('string')).toContain('fullCalcOnLoad="1"');
  });

  it('removes a calcChain part when the template has one', async () => {
    const { buffer, map } = await mini('<row r="5"/>');
    const zip = await JSZip.loadAsync(buffer);
    zip.file('xl/calcChain.xml', '<calcChain/>');
    const out = await fillSeoReportTemplate(await zip.generateAsync({ type: 'nodebuffer' }), map, { cell_a: { cell: 1 } });
    expect((await JSZip.loadAsync(out.buffer)).file('xl/calcChain.xml')).toBeNull();
  });

  it('xmlEscape strips control characters and escapes markup', () => {
    expect(xmlEscape('a\u0001<&>"b')).toBe('a&lt;&amp;&gt;&quot;b');
  });
});

describe('sample export', () => {
  it('writes a sample workbook from simulated data when SEO_REPORT_SAMPLE_DIR is set', async () => {
    const dir = process.env.SEO_REPORT_SAMPLE_DIR;
    if (!dir) return;
    const { buffer } = await fillSeoReportTemplate(template, fieldMap, buildFieldValues(simulatedSnapshot(), approved, ctx));
    writeFileSync(`${dir}/bao-cao-seo-mau.xlsx`, buffer);
    const unapproved = await fillSeoReportTemplate(template, fieldMap, buildFieldValues(simulatedSnapshot(), { kind: 'none' }, ctx));
    writeFileSync(`${dir}/bao-cao-seo-mau-chua-duyet.xlsx`, unapproved.buffer);
  });
});
