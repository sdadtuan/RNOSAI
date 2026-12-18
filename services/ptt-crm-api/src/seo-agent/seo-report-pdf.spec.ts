import { writeFileSync } from 'fs';
import { emptySnapshot, simulatedSections, simulatedSnapshot } from './seo-monthly-report.fixtures';
import { formatVi, healthGrade, niceMax, pdfHealth, pdfMetrics, planMonthlyPdf, renderMonthlyReportPdf } from './seo-report-pdf';

function pageCount(pdf: Buffer): number {
  return (pdf.toString('latin1').match(/\/Type \/Page(?!s)/g) ?? []).length;
}

describe('formatVi', () => {
  it('uses dots for thousands and a comma for decimals', () => {
    expect(formatVi(1234567)).toBe('1.234.567');
    expect(formatVi(1234.5, 1)).toBe('1.234,5');
    expect(formatVi(0)).toBe('0');
    expect(formatVi(12.345, 2)).toBe('12,35');
  });
});

describe('niceMax', () => {
  it('rounds up to a round grid value', () => {
    expect([23, 7, 101, 0, 4.2].map(niceMax)).toEqual([40, 10, 200, 1, 5]);
  });
});

describe('PDF page 1 metrics', () => {
  it('shows an arrow only when last month has a number', () => {
    const snapshot = simulatedSnapshot();
    const metrics = pdfMetrics(snapshot);
    expect(metrics.length).toBeGreaterThanOrEqual(3);
    expect(metrics.length).toBeLessThanOrEqual(4);
    const clicks = metrics.find((m) => m.label.includes('bấm vào'))!;
    expect(clicks.trend).toMatchObject({ direction: 'up', good: true });
    const noPrevious = { ...snapshot, previousKpis: Object.fromEntries(Object.keys(snapshot.previousKpis).map((k) => [k, null])) };
    expect(pdfMetrics(noPrevious).every((m) => m.trend === null)).toBe(true);
  });

  it('a lower position is a good change', () => {
    const snapshot = simulatedSnapshot();
    snapshot.kpis['7'] = null;
    snapshot.kpis['8'] = null;
    snapshot.kpis['10'] = 5;
    snapshot.previousKpis['10'] = 8;
    const position = pdfMetrics(snapshot).find((m) => m.label.includes('Thứ hạng'))!;
    expect(position.trend).toMatchObject({ direction: 'down', good: true });
  });

  it('has no metrics when there is no data', () => {
    expect(pdfMetrics(emptySnapshot())).toEqual([]);
  });
});

describe('PDF overall score', () => {
  it('matches the Excel cover Health score: 63, Trung bình on the sample data', () => {
    expect(pdfHealth(simulatedSnapshot())).toEqual({
      score: 63,
      grade: 'Trung bình',
      parts: [
        { label: 'Tốc độ website', score: expect.closeTo(72.33, 2) },
        { label: 'Tỷ lệ URL đạt CWV', score: expect.closeTo(66.67, 2) },
        { label: 'AI nhắc thương hiệu', score: 50 },
      ],
    });
  });

  it('is hidden when any of KPI 1, 6 or 17 is missing, and ignores the technical and fixed-issue numbers', () => {
    const snapshot = simulatedSnapshot();
    for (const kpi of ['1', '6', '17']) {
      expect(pdfHealth({ ...snapshot, kpis: { ...snapshot.kpis, [kpi]: null } })).toBeNull();
    }
    expect(pdfHealth({ ...snapshot, kpis: { ...snapshot.kpis, '13': null, '14': null, '15': null } })?.score).toBe(63);
    expect(pdfHealth(emptySnapshot())).toBeNull();
    expect(planMonthlyPdf({ ...snapshot, kpis: { ...snapshot.kpis, '6': null } }, simulatedSections()).health).toBeNull();
  });

  it('grades like Excel E31', () => {
    expect([80, 79, 50, 49].map(healthGrade)).toEqual(['Tốt', 'Trung bình', 'Trung bình', 'Kém']);
  });
});

describe('PDF plan', () => {
  it('has one chart and one sentence per later page, in plain words', () => {
    const plan = planMonthlyPdf(simulatedSnapshot(), simulatedSections());
    expect(plan.pages.map((p) => p.id)).toEqual(['gsc', 'cwv', 'issues', 'geo']);
    for (const page of plan.pages) {
      expect(page.conclusion.length).toBeGreaterThan(10);
      expect(page.conclusion).not.toMatch(/\b(CWV|LCP|CLS|INP|CTR|index|crawl)\b/i);
    }
    expect(plan.done).toHaveLength(3);
    expect(plan.next).toHaveLength(3);
    expect(plan.periodLabel).toContain('11/2026');
  });

  it('hides sections that have no data', () => {
    const snapshot = simulatedSnapshot();
    snapshot.geo = [];
    snapshot.issues = [];
    snapshot.cwv = [];
    snapshot.gscDaily = [];
    const plan = planMonthlyPdf(snapshot, simulatedSections());
    expect(plan.pages).toEqual([]);
    const empty = planMonthlyPdf(emptySnapshot(), null);
    expect(empty.pages).toEqual([]);
    expect(empty.metrics).toEqual([]);
    expect(empty.done).toEqual([]);
    expect(empty.next).toEqual([]);
    expect(empty.health).toBeNull();
  });

  it('falls back to a sentence built from the numbers when the narrative has no conclusion', () => {
    const sections = simulatedSections();
    sections.pdf.conclusions = {};
    const plan = planMonthlyPdf(simulatedSnapshot(), sections);
    const gsc = plan.pages.find((p) => p.id === 'gsc')!;
    expect(gsc.conclusion).toContain(formatVi(simulatedSnapshot().kpis['7'] as number));
  });
});

describe('renderMonthlyReportPdf', () => {
  it('renders summary + one page per chart as a real PDF with the three fonts embedded', async () => {
    const plan = planMonthlyPdf(simulatedSnapshot(), simulatedSections());
    const pdf = await renderMonthlyReportPdf(plan);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pageCount(pdf)).toBe(1 + plan.pages.length);
    const text = pdf.toString('latin1');
    expect(text).toMatch(/BeVietnamPro-Regular/);
    expect(text).toMatch(/BeVietnamPro-SemiBold/);
    expect(text).toMatch(/BeVietnamPro-Bold/);
    if (process.env.SEO_REPORT_SAMPLE_DIR) writeFileSync(`${process.env.SEO_REPORT_SAMPLE_DIR}/bao-cao-seo-mau.pdf`, pdf);
  });

  it('renders a single summary page when nothing has data', async () => {
    const pdf = await renderMonthlyReportPdf(planMonthlyPdf(emptySnapshot(), null));
    expect(pageCount(pdf)).toBe(1);
  });
});
