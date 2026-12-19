import PDFDocument from 'pdfkit';
import { resolveReportFont } from './seo-report-file';
import { MonthlySnapshot, NarrativeSections } from './seo-monthly-report.types';
import { formatDateVi, round } from './seo-monthly-report.util';

export const PDF_MOSS = '#4A5D3A';
export const PDF_COPPER = '#B87333';
const INK = '#243027';
const MUTED = '#6b7568';
const LINE = '#d9ddd3';

export type ChartSpec =
  | { kind: 'line'; points: Array<{ label: string; value: number }> }
  | { kind: 'bars'; bars: Array<{ label: string; value: number }>; max: number | null; unit: string };

export interface PdfMetric {
  label: string;
  value: string;
  /** null when last month has no number: no arrow is drawn. */
  trend: { direction: 'up' | 'down' | 'flat'; good: boolean | null; previous: string } | null;
}

export interface PdfChartPage {
  id: 'gsc' | 'cwv' | 'issues' | 'geo';
  title: string;
  chart: ChartSpec;
  conclusion: string;
}

export interface PdfPlan {
  customer: string;
  domain: string;
  periodLabel: string;
  metrics: PdfMetric[];
  health: { score: number; grade: 'Tốt' | 'Trung bình' | 'Kém'; parts: Array<{ label: string; score: number }> } | null;
  done: string[];
  next: string[];
  pages: PdfChartPage[];
}

/** 1234.5 -> "1.234,5". No locale data needed on the server. */
export function formatVi(value: number, digits = 0): string {
  const fixed = round(value, digits).toFixed(digits);
  const [int, frac] = fixed.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return frac ? `${grouped},${frac}` : grouped;
}

interface MetricDef {
  kpi: string;
  label: string;
  higherBetter: boolean;
  format: (v: number) => string;
}

const METRIC_DEFS: MetricDef[] = [
  { kpi: '7', label: 'Lượt khách bấm vào website từ Google', higherBetter: true, format: (v) => formatVi(v) },
  { kpi: '8', label: 'Số lần website hiện trên Google', higherBetter: true, format: (v) => formatVi(v) },
  { kpi: '13', label: 'Điểm sức khỏe kỹ thuật (trên 100)', higherBetter: true, format: (v) => formatVi(v, 1) },
  { kpi: '17', label: 'Tỷ lệ AI nhắc đến thương hiệu', higherBetter: true, format: (v) => `${formatVi(v * 100, 0)}%` },
  { kpi: '10', label: 'Thứ hạng trung bình trên Google', higherBetter: false, format: (v) => formatVi(v, 1) },
  { kpi: '15', label: 'Vấn đề đã được xử lý', higherBetter: true, format: (v) => formatVi(v) },
];

export function pdfMetrics(snapshot: MonthlySnapshot): PdfMetric[] {
  const out: PdfMetric[] = [];
  for (const def of METRIC_DEFS) {
    const value = snapshot.kpis[def.kpi];
    if (value == null) continue;
    const prev = snapshot.previousKpis[def.kpi];
    let trend: PdfMetric['trend'] = null;
    if (prev != null) {
      const direction = round(value, 4) > round(prev, 4) ? 'up' : round(value, 4) < round(prev, 4) ? 'down' : 'flat';
      trend = {
        direction,
        good: direction === 'flat' ? null : (direction === 'up') === def.higherBetter,
        previous: def.format(prev),
      };
    }
    out.push({ label: def.label, value: def.format(value), trend });
    if (out.length === 4) break;
  }
  return out;
}

/**
 * Same rule as the Health score on the Excel cover (D31/E31): the rounded mean of Performance (KPI 1),
 * CWV pass rate × 100 (KPI 6) and AI visibility × 100 (KPI 17). Any missing part means no score at all.
 */
export function pdfHealth(snapshot: MonthlySnapshot): PdfPlan['health'] {
  const k = snapshot.kpis;
  const parts = [
    { label: 'Tốc độ website', score: k['1'] },
    { label: 'Tỷ lệ URL đạt CWV', score: k['6'] == null ? null : (k['6'] as number) * 100 },
    { label: 'AI nhắc thương hiệu', score: k['17'] == null ? null : (k['17'] as number) * 100 },
  ];
  if (parts.some((p) => p.score == null || !Number.isFinite(p.score))) return null;
  const score = round(parts.reduce((s, p) => s + (p.score as number), 0) / parts.length, 0);
  return { score, grade: healthGrade(score), parts: parts.map((p) => ({ label: p.label, score: p.score as number })) };
}

export function healthGrade(score: number): 'Tốt' | 'Trung bình' | 'Kém' {
  return score >= 80 ? 'Tốt' : score >= 50 ? 'Trung bình' : 'Kém';
}

function clean(text: string | undefined): string | null {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value || null;
}

function compare(current: number, previous: number | null, unit: string): string {
  if (previous == null) return '';
  if (current > previous) return `, nhiều hơn tháng trước (${formatVi(previous)} ${unit})`;
  if (current < previous) return `, ít hơn tháng trước (${formatVi(previous)} ${unit})`;
  return ', bằng tháng trước';
}

export function planMonthlyPdf(snapshot: MonthlySnapshot, sections: NarrativeSections | null): PdfPlan {
  const k = snapshot.kpis;
  const conclusions = sections?.pdf.conclusions ?? {};
  const pages: PdfChartPage[] = [];

  if (snapshot.gscDaily.length >= 2 && k['7'] != null) {
    const clicks = k['7'] as number;
    pages.push({
      id: 'gsc',
      title: 'Khách đến từ Google theo từng ngày',
      chart: { kind: 'line', points: snapshot.gscDaily.map((d) => ({ label: d.day.slice(8), value: d.clicks })) },
      conclusion: clean(conclusions.gsc) ?? `Trong tháng có ${formatVi(clicks)} lượt khách bấm vào website từ Google${compare(clicks, snapshot.previousKpis['7'], 'lượt')}.`,
    });
  }

  const speed = snapshot.cwv.filter((r) => r.performance != null).slice(0, 8);
  if (speed.length && k['1'] != null) {
    pages.push({
      id: 'cwv',
      title: 'Tốc độ tải trang (điểm trên 100)',
      chart: {
        kind: 'bars',
        bars: speed.map((r) => ({ label: shortUrl(r.url), value: r.performance as number })),
        max: 100,
        unit: '',
      },
      conclusion: clean(conclusions.cwv) ?? `Điểm tốc độ trung bình của các trang đã đo là ${formatVi(k['1'] as number, 0)} trên 100.`,
    });
  }

  if (snapshot.issues.length) {
    const count = (status: string) => snapshot.issues.filter((i) => i.status === status).length;
    const bars = [
      { label: 'Mới phát hiện', value: count('Phát hiện') },
      { label: 'Đang xử lý', value: count('Đang xử lý') },
      { label: 'Đã sửa', value: count('Đã sửa') + count('Đã xác minh') },
      { label: 'Bỏ qua', value: count('Bỏ qua') },
    ].filter((b) => b.value > 0);
    const total = snapshot.issues.length;
    const fixed = count('Đã sửa') + count('Đã xác minh');
    pages.push({
      id: 'issues',
      title: 'Các vấn đề của website',
      chart: { kind: 'bars', bars, max: null, unit: '' },
      conclusion: clean(conclusions.issues) ?? `Đã ghi nhận ${formatVi(total)} vấn đề, trong đó ${formatVi(fixed)} vấn đề đã được xử lý.`,
    });
  }

  if (snapshot.geo.length && k['17'] != null) {
    const engines = [...new Set(snapshot.geo.map((g) => g.engine))].sort();
    pages.push({
      id: 'geo',
      title: 'Thương hiệu được AI nhắc đến (%)',
      chart: {
        kind: 'bars',
        bars: engines.map((engine) => {
          const rows = snapshot.geo.filter((g) => g.engine === engine);
          return { label: engine, value: round((rows.filter((g) => g.brandMentioned).length / rows.length) * 100, 0) };
        }),
        max: 100,
        unit: '%',
      },
      conclusion: clean(conclusions.geo) ?? `Thương hiệu được các công cụ AI nhắc đến trong ${formatVi((k['17'] as number) * 100, 0)}% lượt kiểm tra.`,
    });
  }

  return {
    customer: snapshot.customer.name ?? '',
    domain: snapshot.customer.domain ?? '',
    periodLabel: `Tháng ${String(snapshot.period.monthNum).padStart(2, '0')}/${snapshot.period.year} (${formatDateVi(snapshot.period.fromDate)} – ${formatDateVi(snapshot.period.toDate)})`,
    metrics: pdfMetrics(snapshot),
    health: pdfHealth(snapshot),
    done: sections?.pdf.done.map((s) => clean(s)).filter((s): s is string => s != null).slice(0, 3) ?? [],
    next: sections?.pdf.next.map((s) => clean(s)).filter((s): s is string => s != null).slice(0, 3) ?? [],
    pages,
  };
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
    return path.length > 28 ? `${path.slice(0, 27)}…` : path;
  } catch {
    return url.length > 28 ? `${url.slice(0, 27)}…` : url;
  }
}

type Doc = InstanceType<typeof PDFDocument>;

function triangle(doc: Doc, x: number, y: number, size: number, up: boolean, color: string): void {
  doc.save().fillColor(color);
  if (up) doc.moveTo(x, y + size).lineTo(x + size, y + size).lineTo(x + size / 2, y).closePath().fill();
  else doc.moveTo(x, y).lineTo(x + size, y).lineTo(x + size / 2, y + size).closePath().fill();
  doc.restore();
}

function drawMetric(doc: Doc, metric: PdfMetric, x: number, y: number, w: number): void {
  doc.save().roundedRect(x, y, w, 92, 6).lineWidth(1).strokeColor(LINE).stroke().restore();
  doc.font('Regular').fontSize(9.5).fillColor(MUTED).text(metric.label, x + 12, y + 10, { width: w - 24, height: 26 });
  doc.font('Bold').fontSize(24).fillColor(PDF_MOSS).text(metric.value, x + 12, y + 36, { width: w - 24 });
  if (!metric.trend) return;
  const { direction, good, previous } = metric.trend;
  const color = good == null ? MUTED : good ? PDF_MOSS : PDF_COPPER;
  if (direction === 'flat') {
    doc.save().moveTo(x + 12, y + 73).lineTo(x + 22, y + 73).lineWidth(2).strokeColor(MUTED).stroke().restore();
  } else {
    triangle(doc, x + 12, y + 68, 10, direction === 'up', color);
  }
  doc.font('Regular').fontSize(9).fillColor(color).text(`Tháng trước: ${previous}`, x + 28, y + 67, { width: w - 40 });
}

/** Rounds a chart maximum up to 1, 2, 4, 5 or 10 times a power of ten so the grid labels are round numbers. */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const unit = value / pow;
  const step = [1, 2, 4, 5, 10].find((s) => unit <= s) ?? 10;
  return step * pow;
}

function drawLine(doc: Doc, chart: Extract<ChartSpec, { kind: 'line' }>, x: number, y: number, w: number, h: number): void {
  const values = chart.points.map((p) => p.value);
  const max = niceMax(Math.max(1, ...values));
  const steps = 4;
  doc.font('Regular').fontSize(8).fillColor(MUTED);
  for (let i = 0; i <= steps; i += 1) {
    const gy = y + h - (h * i) / steps;
    doc.save().moveTo(x + 34, gy).lineTo(x + w, gy).lineWidth(0.5).strokeColor(LINE).stroke().restore();
    doc.text(formatVi((max * i) / steps), x, gy - 4, { width: 30, align: 'right' });
  }
  const px = (i: number) => x + 40 + (chart.points.length === 1 ? 0 : ((w - 46) * i) / (chart.points.length - 1));
  const py = (v: number) => y + h - (h * v) / max;
  doc.save().lineWidth(2).strokeColor(PDF_MOSS);
  chart.points.forEach((p, i) => (i === 0 ? doc.moveTo(px(i), py(p.value)) : doc.lineTo(px(i), py(p.value))));
  doc.stroke().restore();
  chart.points.forEach((p, i) => {
    doc.save().circle(px(i), py(p.value), 2.2).fillColor(PDF_COPPER).fill().restore();
  });
  const every = Math.max(1, Math.ceil(chart.points.length / 12));
  doc.font('Regular').fontSize(8).fillColor(MUTED);
  chart.points.forEach((p, i) => {
    if (i % every === 0) doc.text(p.label, px(i) - 8, y + h + 6, { width: 16, align: 'center' });
  });
}

function drawBars(doc: Doc, chart: Extract<ChartSpec, { kind: 'bars' }>, x: number, y: number, w: number, h: number): void {
  const max = chart.max ?? Math.max(1, ...chart.bars.map((b) => b.value));
  const rowH = Math.min(38, h / Math.max(1, chart.bars.length));
  const labelW = 150;
  chart.bars.forEach((bar, i) => {
    const by = y + i * rowH;
    doc.font('Regular').fontSize(9.5).fillColor(INK).text(bar.label, x, by + rowH / 2 - 6, { width: labelW - 8, height: 14, ellipsis: true });
    const full = w - labelW - 60;
    const len = Math.max(1, (full * bar.value) / max);
    doc.save().rect(x + labelW, by + 6, full, rowH - 14).fillColor('#eef0ea').fill().restore();
    doc.save().rect(x + labelW, by + 6, len, rowH - 14).fillColor(i % 2 === 0 ? PDF_MOSS : PDF_COPPER).fill().restore();
    doc.font('SemiBold').fontSize(10).fillColor(INK).text(`${formatVi(bar.value)}${chart.unit}`, x + labelW + full + 8, by + rowH / 2 - 6, { width: 52 });
  });
}

function bulletList(doc: Doc, title: string, items: string[], x: number, width: number): void {
  if (!items.length) return;
  doc.moveDown(1);
  doc.font('SemiBold').fontSize(13).fillColor(PDF_MOSS).text(title, x, doc.y, { width });
  doc.moveDown(0.3);
  doc.font('Regular').fontSize(11).fillColor(INK);
  for (const item of items) doc.text(`•  ${item}`, x, doc.y, { width, lineGap: 2 });
}

export function renderMonthlyReportPdf(plan: PdfPlan): Promise<Buffer> {
  const fonts = {
    Regular: resolveReportFont('Regular'),
    SemiBold: resolveReportFont('SemiBold'),
    Bold: resolveReportFont('Bold'),
  };
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Báo cáo SEO ${plan.periodLabel}`, Author: 'PTT' } });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      doc.registerFont('Regular', fonts.Regular);
      doc.registerFont('SemiBold', fonts.SemiBold);
      doc.registerFont('Bold', fonts.Bold);
      const left = 48;
      const width = doc.page.width - 96;

      // Page 1: summary
      doc.rect(0, 0, doc.page.width, 8).fillColor(PDF_MOSS).fill();
      doc.font('Bold').fontSize(22).fillColor(PDF_MOSS).text('Báo cáo SEO hằng tháng', left, 40, { width });
      doc.font('SemiBold').fontSize(12).fillColor(PDF_COPPER).text(plan.periodLabel, left, doc.y + 2, { width });
      doc.font('Regular').fontSize(11).fillColor(INK);
      if (plan.customer) doc.text(`Khách hàng: ${plan.customer}`, left, doc.y + 6, { width });
      if (plan.domain) doc.text(`Website: ${plan.domain}`, left, doc.y, { width });

      if (plan.metrics.length) {
        const gap = 12;
        const cardW = (width - gap) / 2;
        const top = doc.y + 16;
        plan.metrics.forEach((metric, i) => {
          drawMetric(doc, metric, left + (i % 2) * (cardW + gap), top + Math.floor(i / 2) * (92 + gap), cardW);
        });
        doc.y = top + Math.ceil(plan.metrics.length / 2) * (92 + gap);
      }
      if (plan.health) {
        doc.moveDown(0.5);
        doc.font('SemiBold').fontSize(12).fillColor(PDF_MOSS).text(`Điểm tổng quan: ${formatVi(plan.health.score)}/100 · ${plan.health.grade}`, left, doc.y, { width });
        doc.font('Regular').fontSize(9.5).fillColor(MUTED).text(plan.health.parts.map((p) => p.label).join(' · '), left, doc.y, { width });
      }
      bulletList(doc, 'Việc đã làm trong tháng', plan.done, left, width);
      bulletList(doc, 'Việc dự kiến tháng tới', plan.next, left, width);

      // One chart and one sentence per page.
      for (const page of plan.pages) {
        doc.addPage();
        doc.rect(0, 0, doc.page.width, 8).fillColor(PDF_MOSS).fill();
        doc.font('Bold').fontSize(18).fillColor(PDF_MOSS).text(page.title, left, 40, { width });
        const top = 96;
        const height = 300;
        if (page.chart.kind === 'line') drawLine(doc, page.chart, left, top, width, height);
        else drawBars(doc, page.chart, left, top, width, height);
        doc.font('SemiBold').fontSize(13).fillColor(INK).text(page.conclusion, left, top + height + 50, { width, lineGap: 3 });
      }
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
