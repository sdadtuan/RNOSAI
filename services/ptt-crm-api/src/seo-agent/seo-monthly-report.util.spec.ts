import {
  aggregateGsc,
  buildSnapshot,
  allowedNumberKeys,
  computeKpis,
  findUnverifiedNumbers,
  ictDate,
  issueCounts,
  narrativeTexts,
  parseMonth,
  pickNonOverlappingWindows,
  previousMonth,
  sanitizeNarrative,
  snapshotHash,
} from './seo-monthly-report.util';
import { emptySnapshot, simulatedMonth, simulatedSections, simulatedSnapshot } from './seo-monthly-report.fixtures';
import { formatVi } from './seo-report-pdf';

describe('month periods in ICT', () => {
  it('builds inclusive start and exclusive end at +07:00', () => {
    expect(parseMonth('2026-11')).toMatchObject({ fromDate: '2026-11-01', toDate: '2026-11-30', days: 30, startsAt: '2026-11-01T00:00:00+07:00', endsAt: '2026-12-01T00:00:00+07:00' });
    expect(parseMonth('2026-12')).toMatchObject({ toDate: '2026-12-31', endsAt: '2027-01-01T00:00:00+07:00' });
    expect(parseMonth('2028-02')?.days).toBe(29);
  });

  it('rejects anything that is not YYYY-MM', () => {
    for (const bad of ['2026-13', '2026-1', '2026-00', 'abc', '', '2026-11-01', '202611']) expect(parseMonth(bad)).toBeNull();
  });

  it('previous month wraps over the year', () => {
    expect(previousMonth(parseMonth('2027-01')!).month).toBe('2026-12');
    expect(previousMonth(parseMonth('2026-11')!).month).toBe('2026-10');
  });

  it('puts an instant on the ICT calendar day', () => {
    expect(ictDate('2026-10-31T17:00:00Z')).toBe('2026-11-01');
    expect(ictDate('2026-11-30T16:59:59Z')).toBe('2026-11-30');
    expect(ictDate('2026-11-30T17:00:00Z')).toBe('2026-12-01');
  });
});

describe('GSC windows never overlap', () => {
  const period = parseMonth('2026-11')!;
  const rolling = Array.from({ length: 30 }, (_, i) => {
    const start = new Date(Date.UTC(2026, 9, 25 + i));
    const end = new Date(start.getTime() + 6 * 86400000);
    return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
  });

  it('picks only windows fully inside the month, without overlap', () => {
    const picked = pickNonOverlappingWindows(rolling, period);
    expect(picked.length).toBeGreaterThanOrEqual(3);
    for (const w of picked) {
      expect(w.start >= '2026-11-01').toBe(true);
      expect(w.end <= '2026-11-30').toBe(true);
    }
    for (let i = 1; i < picked.length; i += 1) expect(picked[i].start > picked[i - 1].end).toBe(true);
  });

  it('is deterministic and handles duplicates and empty input', () => {
    const a = pickNonOverlappingWindows([...rolling, ...rolling], period);
    const b = pickNonOverlappingWindows([...rolling].reverse(), period);
    expect(a).toEqual(b);
    expect(pickNonOverlappingWindows([], period)).toEqual([]);
  });

  it('sums clicks over the picked windows only, so a click is never counted twice', () => {
    const picked = pickNonOverlappingWindows(rolling, period);
    const rows = rolling
      .filter((w) => picked.some((p) => p.start === w.start && p.end === w.end))
      .map((w) => ({ windowStart: w.start, windowEnd: w.end, key: 'q', clicks: 10, impressions: 100, position: 5 }));
    const [agg] = aggregateGsc(rows);
    expect(agg.clicks).toBe(10 * picked.length);
  });

  it('weights position by impressions', () => {
    const [agg] = aggregateGsc([
      { windowStart: 'a', windowEnd: 'b', key: 'q', clicks: 1, impressions: 300, position: 10 },
      { windowStart: 'c', windowEnd: 'd', key: 'q', clicks: 1, impressions: 100, position: 2 },
      { windowStart: 'e', windowEnd: 'f', key: 'q', clicks: 0, impressions: 0, position: 0 },
    ]);
    expect(agg.position).toBe(8);
  });
});

describe('KPIs come only from the data', () => {
  it('computes from rows', () => {
    const month = simulatedMonth('2026-11');
    const kpis = computeKpis(month);
    expect(kpis['7']).toBe(month.gscDaily.reduce((s, d) => s + d.clicks, 0));
    expect(kpis['8']).toBe(month.gscDaily.reduce((s, d) => s + d.impressions, 0));
    expect(kpis['9']).toBeCloseTo((kpis['7'] as number) / (kpis['8'] as number), 10);
    expect(kpis['13']).toBe(month.technicalAudit?.score);
    expect(kpis['14']).toBe(4);
    expect(kpis['15']).toBe(1);
    expect(kpis['16']).toBe(1);
    expect(kpis['17']).toBe(0.5);
    expect(kpis['18']).toBe(2);
    expect(kpis['19']).toBe(1);
    expect(kpis['6']).toBeCloseTo(2 / 3, 10);
  });

  it('has no number for a metric without a source', () => {
    const kpis = simulatedSnapshot().kpis;
    for (const n of ['5', '11', '12', '18x', '20']) expect(kpis[n] ?? null).toBeNull();
  });

  it('is null everywhere when the month is empty, nothing is defaulted to zero', () => {
    const snapshot = emptySnapshot();
    expect(Object.values(snapshot.kpis).every((v) => v === null)).toBe(true);
    expect(Object.values(snapshot.previousKpis).every((v) => v === null)).toBe(true);
    expect(issueCounts({ issues: [], geoAudit: null })).toEqual({ technical: null, geo: null });
  });

  it('a GEO audit that ran with no issues is a real zero, not a missing number', () => {
    expect(issueCounts({ issues: [], geoAudit: { score: null, pagesChecked: 1, date: '2026-11-01' } })).toEqual({ technical: null, geo: 0 });
  });

  it('previous month values come from the previous month rows', () => {
    const snapshot = simulatedSnapshot();
    expect(snapshot.previousKpis['7']).toBe(simulatedMonth('2026-10', 0.8).gscDaily.reduce((s, d) => s + d.clicks, 0));
    expect(snapshot.topQueries[0].clicksPrev).toBe(96);
    const alone = buildSnapshot({ customer: snapshot.customer, period: snapshot.period, current: simulatedMonth('2026-11'), previous: null });
    expect(alone.topQueries[0].clicksPrev).toBeNull();
    expect(alone.previousKpis['7']).toBeNull();
  });
});

describe('snapshot hash', () => {
  it('is stable and changes with any number', () => {
    const a = simulatedSnapshot();
    const b = simulatedSnapshot();
    expect(snapshotHash(a)).toBe(snapshotHash(b));
    b.gscDaily[0].clicks += 1;
    expect(snapshotHash(a)).not.toBe(snapshotHash(b));
    const reordered = JSON.parse(JSON.stringify(a));
    expect(snapshotHash(reordered)).toBe(snapshotHash(a));
  });
});

describe('numbers in AI text', () => {
  const snapshot = simulatedSnapshot();
  const allowed = allowedNumberKeys(snapshot);
  const clicks = snapshot.kpis['7'] as number;

  it('accepts numbers of the snapshot in several notations', () => {
    const texts = [
      `Tháng này có ${clicks} lượt nhấp, tức ${formatVi(clicks)} lượt.`,
      'Tỷ lệ AI nhắc thương hiệu là 50%.',
      'Điểm kỹ thuật đạt 78,5 trên 100? Không, 78.5 điểm.',
      'Từ 01/11/2026 đến 30/11/2026, workflow WF04 chạy tại https://example.vn/p/123.',
      '1. Việc đầu tiên',
    ];
    expect(findUnverifiedNumbers(texts, allowed)).toEqual([]);
  });

  it('flags a number that is not in the snapshot', () => {
    expect(findUnverifiedNumbers(['Lượt nhấp tăng 7777 trong tháng.', 'Tăng 31,4% so với tháng trước.'], allowed).sort()).toEqual(['31,4', '7777']);
  });

  it('does not let a verified number hide an unverified one in the same text', () => {
    expect(findUnverifiedNumbers([`${clicks} lượt nhấp và 987654 lượt hiển thị`], allowed)).toEqual(['987654']);
  });

  it('checks every free text field of a narrative', () => {
    const sections = simulatedSections();
    sections.pdf.conclusions.gsc = 'Có 424242 lượt nhấp.';
    sections.plan[0].note = 'Tăng 555 trang';
    expect(findUnverifiedNumbers(narrativeTexts(sections), allowed).sort()).toEqual(['424242', '555']);
    expect(findUnverifiedNumbers(narrativeTexts(simulatedSections()), allowed)).toEqual([]);
  });
});

describe('sanitizeNarrative', () => {
  it('clamps sizes, drops bad kpi targets and never throws on junk', () => {
    const out = sanitizeNarrative({
      summary_lines: Array.from({ length: 9 }, (_, i) => ` dòng ${'x'.repeat(500)} ${i}`),
      cwv_comments: ['a', 'b', 'c', 'd'],
      kpi_targets: [{ kpi_no: 7, target: 100 }, { kpi_no: 7, target: 200 }, { kpi_no: 1, target: 90 }, { kpi_no: 18, target: 5 }, { kpi_no: 13, target: -1 }, { kpi_no: 13, target: 'abc' }],
      plan: Array.from({ length: 30 }, (_, i) => ({ task: `việc ${i}` })),
      pdf: { done: ['1', '2', '3', '4'], conclusions: { gsc: '  ' } },
    });
    expect(out.summary_lines).toHaveLength(5);
    expect(out.summary_lines[0].length).toBeLessThanOrEqual(400);
    expect(out.cwv_comments).toHaveLength(3);
    expect(out.kpi_targets).toEqual([{ kpi_no: 7, target: 100 }]);
    expect(out.plan).toHaveLength(20);
    expect(out.pdf.done).toHaveLength(3);
    expect(out.pdf.conclusions.gsc).toBeUndefined();
    expect(sanitizeNarrative(null).summary_lines).toEqual([]);
    expect(sanitizeNarrative('x').plan).toEqual([]);
  });
});
