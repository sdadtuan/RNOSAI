import { cwvFieldNote } from './seo-cwv-field';
import { buildFieldValues } from './seo-monthly-report.fields';
import { MonthlySnapshot } from './seo-monthly-report.types';
import { readFileSync } from 'fs';
import { join } from 'path';

const REASON = 'Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập';

function snapshotWithMissingField(): MonthlySnapshot {
  return {
    schema: 1,
    customer: { id: '1', name: 'PTT', domain: 'ptt.test', accountManager: null },
    period: {
      month: '2026-12', year: 2026, monthNum: 12, fromDate: '2026-12-01', toDate: '2026-12-31',
      days: 31, startsAt: '2026-12-01T00:00:00+07:00', endsAt: '2027-01-01T00:00:00+07:00',
    },
    cwv: [{
      url: 'https://ptt.test/', device: 'Mobile', measuredAt: '2026-12-02T03:00:00.000Z',
      performance: 80, lcpMs: 1800, cls: 0.02, inpMs: 90, ttfbMs: null,
      fieldLcpMs: null, fieldInpMs: null, fieldCls: null, fieldAvailable: false, fieldNote: REASON,
    }],
    cwvTotal: 1,
    gscDaily: [],
    gscWindows: [],
    topQueries: [],
    topPages: [],
    issues: [],
    technicalAudit: null,
    geoAudit: null,
    geo: [],
    geoTotal: 0,
    proposals: [],
    approvals: [],
    kpis: {},
    previousKpis: {},
  };
}

describe('CWV field display', () => {
  it('returns the CrUX reason and does not substitute the lab number', () => {
    expect(cwvFieldNote(null, false)).toBe(REASON);
    expect(cwvFieldNote(1800, false)).toBe(REASON);
    expect(cwvFieldNote(2100, true)).toBeNull();
  });

  it('puts the field reason on the monthly report note and keeps the lab LCP as lab', () => {
    const values = buildFieldValues(snapshotWithMissingField(), { kind: 'none' }, { preparedBy: null, generatedAt: new Date('2026-12-31T00:00:00Z') });
    const cwv = values.t_cwv as { rows: Array<{ lcp_ms: number | null }> };
    const notes = values.t_cwv_notes as { rows: Array<{ note: string | null }> };
    expect(cwv.rows[0].lcp_ms).toBe(1800);
    expect(notes.rows[0].note).toBe(REASON);
    expect(notes.rows[0].note).not.toBe('1800');
  });

  it('monthly report reader does not import PSI, GSC, GA4, or an LLM client', () => {
    const source = readFileSync(join(__dirname, 'seo-monthly-report.repository.ts'), 'utf8');
    const imports = source.split('\n').filter((line) => line.startsWith('import ')).join('\n');
    expect(imports).not.toMatch(/pagespeed|seo-gsc|ga4|openai|dataforseo/i);
    const field = readFileSync(join(__dirname, 'seo-cwv-field.ts'), 'utf8');
    expect(field).not.toMatch(/pagespeed|seo-gsc|ga4|openai|dataforseo|fetch\(/i);
  });
});
