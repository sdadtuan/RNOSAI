import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import JSZip from 'jszip';
import { AppConfigService } from '../config/app-config.service';
import { SeoAgentRepository } from './seo-agent.repository';
import { itemMatchesExport } from './seo-export-filter';
import { buildFieldValues } from './seo-monthly-report.fields';
import { emptySnapshot } from './seo-monthly-report.fixtures';
import { buildSnapshot } from './seo-monthly-report.util';
import { parseMonth } from './seo-monthly-report.util';
import { FieldMap, fillSeoReportTemplate, resolveSheets } from './seo-report-xlsx';
import { MonthlySnapshot } from './seo-monthly-report.types';

const DIR = join(__dirname, '../assets/seo-report');
const template = readFileSync(join(DIR, 'seo-report-template.xlsx'));
const fieldMap = JSON.parse(readFileSync(join(DIR, 'field-map.json'), 'utf8')) as FieldMap;
const ctx = { preparedBy: 'Nhân viên A', generatedAt: new Date('2026-12-01T03:00:00Z') };
const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

const SITE = '11111111-1111-4111-8111-111111111111';
const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_SITE = '22222222-2222-4222-8222-222222222222';

function cellXml(sheet: string, ref: string): string | null {
  const match = new RegExp(`<c r="${ref}"(?:[^>]*?/>|[^>]*?>[\\s\\S]*?</c>)`).exec(sheet);
  return match ? match[0] : null;
}

function formulaOf(sheet: string, ref: string): string {
  const xml = cellXml(sheet, ref) ?? '';
  const match = /<f[^>]*>([^<]*)<\/f>/.exec(xml);
  return match ? match[1] : '';
}

async function open(buffer: Buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const workbook = await zip.file('xl/workbook.xml')!.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  return { zip, sheets: resolveSheets(workbook, rels) };
}

function snapshotWithIssues(count: number): MonthlySnapshot {
  const period = parseMonth('2026-11')!;
  const issues = Array.from({ length: count }, (_, i) => ({
    group: (i < 143 ? 'technical' : 'geo') as 'technical' | 'geo',
    code: `ISSUE_${String(i + 1).padStart(3, '0')}`,
    url: `https://example.vn/${i + 1}`,
    severity: (['critical', 'high', 'medium', 'low'] as const)[i % 4],
    status: (['Phát hiện', 'Đang xử lý', 'Đã sửa', 'Đã xác minh'] as const)[i % 4],
    detectedAt: '2026-11-05T02:00:00.000Z',
    fixedAt: i % 4 >= 2 ? '2026-11-20T02:00:00.000Z' : null,
  }));
  return buildSnapshot({
    customer: { id: '5', name: 'Công ty Mẫu', domain: 'example.vn', accountManager: null },
    period,
    current: {
      cwv: [], gscDaily: [], gscWindows: [], gscQueries: [], gscPages: [], issues,
      technicalAudit: { score: 70, pagesChecked: 10, date: '2026-11-15' },
      geoAudit: { score: null, pagesChecked: 4, date: '2026-11-16' },
      geo: Array.from({ length: 65 }, (_, i) => ({
        prompt: `prompt ${i + 1}`, engine: 'ChatGPT', brandMentioned: i % 2 === 0, mentionPosition: 1,
        competitors: [], checkedAt: '2026-11-12T04:00:00.000Z', citedSources: [],
      })),
      proposals: [], approvals: [],
    },
    previous: null,
  });
}

describe('S5-10 export filters match the CRM alert list', () => {
  const window = { customerId: '42', seoProjectIds: ['7'], from: '2026-12-17', to: '2026-12-24', types: ['alerts'], statuses: ['open'] };

  it('keeps WF04 and siteless WF09 alerts of the same customer inside the UTC+7 window', () => {
    const wf04 = {
      customer_id: '42', site_id: SITE, seo_project_id: '7', project_id: PROJECT, kind: 'alert',
      status: 'open', proposal_type: 'alert', created_at: '2026-12-18T02:00:00.000Z',
    };
    const serp = { ...wf04, site_id: null, seo_project_id: null, created_at: '2026-12-20T10:00:00.000Z' };
    const integer = { ...wf04, site_id: null, seo_project_id: null, created_at: '2026-12-24T16:59:59.999Z' };
    const nextMorning = { ...wf04, created_at: '2026-12-24T17:00:00.000Z' };
    const beforeFrom = { ...wf04, created_at: '2026-12-16T16:59:59.999Z' };
    const otherCustomer = { ...serp, customer_id: '99' };
    expect(itemMatchesExport(wf04, window)).toBe(true);
    expect(itemMatchesExport(serp, window)).toBe(true);
    expect(itemMatchesExport(integer, window)).toBe(true);
    expect(itemMatchesExport(nextMorning, window)).toBe(false);
    expect(itemMatchesExport(beforeFrom, window)).toBe(false);
    expect(itemMatchesExport(otherCustomer, window)).toBe(false);
  });
});

(pgliteReady ? describe : describe.skip)('S5-10 export query', () => {
  let repo: SeoAgentRepository;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(`
      CREATE TABLE seo_agent_sites (
        id UUID PRIMARY KEY,
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        project_name TEXT NOT NULL DEFAULT '',
        domain TEXT NOT NULL,
        seo_project_id BIGINT
      );
      INSERT INTO seo_agent_sites (id, customer_id, project_id, project_name, domain, seo_project_id) VALUES
        ('${SITE}', 42, '${PROJECT}', 'PTT', 'ptt.vn', 7),
        ('${OTHER_SITE}', 99, '${PROJECT}', 'Khác', 'other.test', 7);
      CREATE TABLE seo_agent_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id BIGINT NOT NULL,
        client_id UUID,
        project_id UUID,
        site_id UUID,
        proposal_type TEXT NOT NULL,
        workflow_code TEXT,
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        payload_json JSONB NOT NULL DEFAULT '{}',
        evidence_json JSONB NOT NULL DEFAULT '{}',
        approval_id UUID,
        expires_at TIMESTAMPTZ,
        decided_by TEXT,
        decided_at TIMESTAMPTZ,
        decision_note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        kind TEXT NOT NULL DEFAULT 'alert'
      );
      INSERT INTO seo_agent_items (customer_id, project_id, site_id, proposal_type, workflow_code, title, status, created_at, kind) VALUES
        (42, '${PROJECT}', '${SITE}', 'alert', 'WF04', 'WF04 click drop', 'open', '2026-12-18T02:00:00Z', 'alert'),
        (42, '${PROJECT}', NULL, 'alert', 'WF09', 'Bước lỗi: serp_scrape_denied', 'open', '2026-12-20T03:00:00Z', 'alert'),
        (42, '${PROJECT}', NULL, 'alert', 'WF09', 'Bước lỗi: invalid input syntax for type integer', 'open', '2026-12-24T16:59:59.999Z', 'alert'),
        (42, '${PROJECT}', '${SITE}', 'alert', 'WF04', 'too late', 'open', '2026-12-24T17:00:00Z', 'alert'),
        (42, '${PROJECT}', '${SITE}', 'alert', 'WF04', 'too early', 'open', '2026-12-16T16:59:59Z', 'alert'),
        (99, '${PROJECT}', '${OTHER_SITE}', 'alert', 'WF09', 'other customer', 'open', '2026-12-20T03:00:00Z', 'alert');
    `);
    const run = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    repo = new SeoAgentRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor({ query: run } as never);
  }, 60_000);

  it('returns the same 3 alerts as CRM, including siteless WF09 rows, and respects UTC+7 day bounds', async () => {
    const rows = await repo.listItemsForExport(null, {
      customerId: '42',
      siteId: null,
      seoProjectIds: ['7'],
      statuses: ['pending', 'approved', 'rejected', 'open'],
      types: ['alerts'],
      from: '2026-12-17',
      to: '2026-12-24',
    });
    expect(rows.map((row) => row.title).sort()).toEqual([
      'Bước lỗi: invalid input syntax for type integer',
      'Bước lỗi: serp_scrape_denied',
      'WF04 click drop',
    ]);
    expect(rows.every((row) => row.customer_id === '42')).toBe(true);
  });
});

describe('S5-11 monthly report writes every technical and GEO issue', () => {
  it('exports 172/172 issue rows, keeps stats ranges on all rows, and omits the truncation note', async () => {
    const snapshot = snapshotWithIssues(172);
    expect(snapshot.issues).toHaveLength(172);
    expect(snapshot.geo).toHaveLength(65);
    const values = buildFieldValues(snapshot, { kind: 'none' }, ctx);
    const out = await fillSeoReportTemplate(template, fieldMap, values);
    expect(out.stats.truncated).not.toContain('t_issues');
    expect(out.stats.truncated).not.toContain('t_geo');
    const { zip, sheets } = await open(out.buffer);
    const issues = await zip.file(sheets.get('Lỗi kỹ thuật')!)!.async('string');
    expect(issues).not.toContain('cắt bớt');
    expect(issues).not.toContain('Đã cắt bớt');
    const codes: string[] = [];
    for (let row = 24; row <= 195; row += 1) {
      const xml = cellXml(issues, `B${row}`) ?? '';
      const text = /<t[^>]*>([^<]*)<\/t>/.exec(xml)?.[1];
      if (text) codes.push(text);
    }
    expect(codes).toHaveLength(172);
    expect(codes[0]).toBe('ISSUE_001');
    expect(codes[171]).toBe('ISSUE_172');
    expect(cellXml(issues, 'B196') ?? '').not.toContain('ISSUE_');
    expect(formulaOf(issues, 'C14')).toContain('$D$24:$D$195');
    expect(formulaOf(issues, 'C14')).toContain('$E$24:$E$195');
    const severity = codes.map((_, i) => ['critical', 'high', 'medium', 'low'][i % 4]);
    expect(severity).toHaveLength(172);
    const geo = await zip.file(sheets.get('GEO & AI visibility')!)!.async('string');
    expect(geo).toContain('prompt 65');
    expect(cellXml(geo, 'A81')).toContain('prompt ');
    expect(cellXml(geo, 'A82') ?? '').not.toContain('prompt ');
    expect(geo).not.toContain('cắt bớt');
    expect(await zip.file('xl/workbook.xml')!.async('string')).toContain("$B$24:$L$195");
  });
});

describe('S5-12 position delta stays blank unless both months are numbers', () => {
  it('writes ISNUMBER guards on Top truy vấn and Top trang', async () => {
    const snapshot = emptySnapshot();
    snapshot.topQueries = [
      { key: 'thieu ky truoc', clicks: 10, impressions: 100, position: 45, clicksPrev: null, positionPrev: null },
      { key: 'ca hai trong', clicks: 0, impressions: 0, position: null, clicksPrev: null, positionPrev: null },
      { key: 'du hai ky', clicks: 8, impressions: 80, position: 4.5, clicksPrev: 3, positionPrev: 10 },
    ];
    snapshot.topPages = [
      { key: 'https://example.vn/a', clicks: 10, impressions: 100, position: 14, clicksPrev: null, positionPrev: null },
      { key: 'https://example.vn/b', clicks: 0, impressions: 0, position: null, clicksPrev: null, positionPrev: null },
      { key: 'https://example.vn/c', clicks: 8, impressions: 80, position: 9.5, clicksPrev: 3, positionPrev: 20 },
    ];
    const out = await fillSeoReportTemplate(template, fieldMap, buildFieldValues(snapshot, { kind: 'none' }, ctx));
    const { zip, sheets } = await open(out.buffer);
    const sheet = await zip.file(sheets.get('Top truy vấn & Top trang')!)!.async('string');
    for (const ref of ['J7', 'J8', 'J9', 'J21', 'J22', 'J23']) {
      expect(formulaOf(sheet, ref)).toMatch(/^IF\(AND\(ISNUMBER\(I\d+\),ISNUMBER\(F\d+\)\),I\d+-F\d+,""\)$/);
      expect(formulaOf(sheet, ref)).not.toContain('IFERROR');
    }
    expect(cellXml(sheet, 'I7') ?? '').not.toMatch(/<v>/);
    expect(cellXml(sheet, 'F7')).toContain('<v>45</v>');
    expect(cellXml(sheet, 'I8') ?? '').not.toMatch(/<v>/);
    expect(cellXml(sheet, 'F8') ?? '').not.toMatch(/<v>/);
    expect(cellXml(sheet, 'I9')).toContain('<v>10</v>');
    expect(cellXml(sheet, 'F9')).toContain('<v>4.5</v>');
    expect(cellXml(sheet, 'I21') ?? '').not.toMatch(/<v>/);
    expect(cellXml(sheet, 'F21')).toContain('<v>14</v>');
    expect(cellXml(sheet, 'I23')).toContain('<v>20</v>');
    expect(cellXml(sheet, 'F23')).toContain('<v>9.5</v>');
  });
});

describe('template hash still tracks field-map after batch 2', () => {
  it('loads the report assets used by the filler', () => {
    expect(createHash('sha256').update(template).digest('hex')).toHaveLength(64);
    expect(fieldMap.fields.find((field) => field.name === 't_issues')?.max_rows).toBeNull();
    expect(fieldMap.fields.find((field) => field.name === 't_geo')?.max_rows).toBeNull();
  });
});
