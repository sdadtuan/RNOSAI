import PDFDocument from 'pdfkit';
import { resolveReportFont } from './seo-report-file';
import { storedNumber } from './seo-report-full.figures';
import { buildFullReportModel, FullReportModel, ReportChapter, ReportItem } from './seo-report-full.model';
import { FullReportSnapshot, missingDisplay } from './seo-report-full.types';

const PAGE: [number, number] = [1280, 720];
const LEFT = 48;
const WIDTH = 1184;
const BOTTOM = 670;
const TOP = 36;
const INK = '#1c2421';
const MUTED = '#5c6b66';

export interface RenderedReport {
  buffer: Buffer;
  pageMap: Record<string, number>;
  pageCount: number;
}

export interface ReportLimit {
  ruleCode: string;
  level: string;
  passed: boolean;
  message: string;
}

export function renderFullReportPdf(snapshot: FullReportSnapshot, options: { official: boolean; limits?: ReportLimit[] }): Promise<RenderedReport> {
  const model = buildFullReportModel(snapshot);
  const limits = options.limits ?? [];
  return renderPass(snapshot, model, options.official, limits, null).then((first) => renderPass(snapshot, model, options.official, limits, first.pageMap));
}

function renderPass(
  snapshot: FullReportSnapshot,
  model: FullReportModel,
  official: boolean,
  limits: ReportLimit[],
  knownPages: Record<string, number> | null,
): Promise<RenderedReport> {
  const fonts = {
    Regular: resolveReportFont('Regular'),
    SemiBold: resolveReportFont('SemiBold'),
    Bold: resolveReportFont('Bold'),
  };
  const created = new Date(snapshot.closedAt);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: PAGE,
      margin: 36,
      bufferPages: true,
      info: {
        Title: `Báo cáo SEO & GEO ${snapshot.period}`,
        Author: 'PTT',
        CreationDate: created,
        ModDate: created,
      },
    });
    const chunks: Buffer[] = [];
    let page = 1;
    const pageMap: Record<string, number> = {};
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), pageMap, pageCount: page }));
    try {
      doc.registerFont('Regular', fonts.Regular);
      doc.registerFont('SemiBold', fonts.SemiBold);
      doc.registerFont('Bold', fonts.Bold);
      const mark = (key: string) => { pageMap[key] = page; };
      const footer = () => {
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font('Regular').fontSize(9).fillColor('#5c6b66').text(`Trang ${page}`, LEFT, 688, { width: WIDTH, align: 'right', lineBreak: false });
        if (!official) {
          doc.save();
          doc.font('Bold').fontSize(42).fillColor('#b42318').opacity(0.18).text('BẢN NHÁP', 360, 320, { width: 560, align: 'center', lineBreak: false });
          doc.restore();
        }
        doc.page.margins.bottom = bottom;
      };
      const addPage = () => {
        footer();
        doc.addPage({ size: PAGE, margin: 36 });
        page += 1;
      };
      const ensure = (need: number) => {
        if (doc.y > TOP && doc.y + need > BOTTOM) {
          addPage();
          doc.y = TOP;
        }
      };
      const heightOf = (lines: Line[]) => lines.reduce(
        (sum, line) => sum + line.gap + doc.font(line.font).fontSize(line.size).heightOfString(line.text, { width: WIDTH }),
        0,
      );
      const draw = (lines: Line[]) => {
        for (const line of lines) {
          doc.font(line.font).fontSize(line.size).fillColor(line.color).text(line.text, LEFT, doc.y + line.gap, { width: WIDTH });
        }
      };

      // Cover
      doc.rect(0, 0, 1280, 12).fill('#1f4d3a');
      doc.font('Bold').fontSize(32).fillColor('#1f4d3a').text(model.cover.title, LEFT, 80, { width: WIDTH });
      doc.font('SemiBold').fontSize(18).fillColor('#8a5a2b').text(`Kỳ ${model.cover.periodStart} – ${model.cover.periodEnd}`, LEFT, doc.y + 8, { width: WIDTH });
      doc.font('Regular').fontSize(14).fillColor('#1c2421').text(`Khách hàng: ${model.cover.customerName || 'Chưa có dữ liệu. Lý do: chưa có tên khách.'}`, LEFT, doc.y + 12, { width: WIDTH });
      doc.text(model.cover.scope, LEFT, doc.y + 6, { width: WIDTH });
      doc.font('SemiBold').fontSize(13).text('Kỳ dữ liệu thực tế từng nguồn', LEFT, doc.y + 16, { width: WIDTH });
      doc.font('Regular').fontSize(11);
      for (const source of model.cover.sources) {
        doc.text(`${source.screen} · ${source.key}: ${source.actualRange || 'Chưa có dữ liệu'} · ${source.status}${source.reason ? ` · ${source.reason}` : ''}`, LEFT, doc.y + 2, { width: WIDTH });
      }
      addPage();

      // TOC
      mark('ref:toc');
      doc.font('Bold').fontSize(22).fillColor('#1f4d3a').text('Mục lục', LEFT, 48, { width: WIDTH });
      doc.moveDown(0.6);
      for (const entry of model.toc) {
        const target = knownPages?.[entry.key];
        const label = target ? `${entry.title}  ·  trang ${target}` : `${entry.title}  ·  {{${entry.key}}}`;
        doc.font('Regular').fontSize(13).fillColor('#1c2421').text(label, LEFT, doc.y + 4, { width: WIDTH });
      }
      addPage();

      for (const chapter of model.chapters) {
        mark(chapter.pageRef);
        doc.font('Bold').fontSize(20).fillColor('#1f4d3a').text(`${chapter.id}. ${chapter.title}`, LEFT, 48, { width: WIDTH });
        doc.font('Regular').fontSize(11).fillColor('#5c6b66').text(`Trạng thái: ${chapter.status}`, LEFT, doc.y + 4, { width: WIDTH });
        const notes: Line[] = chapter.notes.map((note) => ({ text: note, font: 'Regular', size: 11, color: INK, gap: 6 }));
        const content = chapter.id === '08'
          ? snapshot.sources.find((row) => row.key === 'content')?.payload as { audit?: Array<{ url?: string; qualityScore?: unknown }> } | null
          : null;
        const audit: Line[] = (content?.audit ?? []).map((row) => ({
          text: `${row.url || 'URL'} · ${storedNumber(row.qualityScore) == null ? missingDisplay('trang chưa có điểm chất lượng') : `điểm ${storedNumber(row.qualityScore)}`}`, font: 'Regular', size: 10, color: INK, gap: 2,
        }));
        const sourceLine: Line = { text: chapterSourceLine(snapshot, chapter), font: 'Regular', size: 9, color: MUTED, gap: 10 };
        const tail = [...notes, ...audit, sourceLine];
        const tailHeight = heightOf(tail);
        let blocks = chapter.items.map((item) => itemLines(item, false));
        const total = blocks.reduce((sum, block) => sum + heightOf(block), tailHeight);
        if (doc.y + total > BOTTOM) blocks = chapter.items.map((item) => itemLines(item, true));

        // Keep the last item, the notes and the chapter source on one page.
        const last = blocks.length - 1;
        const keepTail = last >= 0 && heightOf(blocks[last]) + tailHeight <= BOTTOM - TOP;
        blocks.forEach((block, index) => {
          const group = keepTail && index === last ? [...block, ...tail] : block;
          ensure(heightOf(group));
          draw(group);
        });
        if (!keepTail) {
          tail.forEach((line, index) => {
            ensure(heightOf(index === tail.length - 2 ? [line, sourceLine] : [line]));
            draw([line]);
          });
        }
        if (chapter.id === '04') {
          const monthly = snapshot.sources.find((row) => row.key === 'monthly')?.payload as { gscDaily?: unknown[] } | null;
          if ((monthly?.gscDaily?.length ?? 0) >= 2) ensure(144);
          drawBars(doc, snapshot);
        }
        addPage();
      }
      mark('ref:limits');
      doc.font('Bold').fontSize(20).fillColor('#1f4d3a').text('Giới hạn dữ liệu', LEFT, 48, { width: WIDTH });
      const openLimits = limits.filter((row) => !row.passed);
      if (openLimits.length === 0) {
        doc.font('Regular').fontSize(12).fillColor('#1c2421').text('Không có cảnh báo hoặc lỗi đối soát.', LEFT, doc.y + 8, { width: WIDTH });
      } else {
        for (const row of openLimits) {
          ensure(30);
          doc.font('Regular').fontSize(11).fillColor('#1c2421').text(`${row.ruleCode} · ${row.level} · ${row.message}`, LEFT, doc.y + 4, { width: WIDTH });
        }
      }
      footer();
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

interface Line {
  text: string;
  font: 'Regular' | 'SemiBold';
  size: number;
  color: string;
  gap: number;
}

function itemLines(item: ReportItem, compact: boolean): Line[] {
  const source: Line[] = item.sourceScreen
    ? [{ text: `Nguồn: ${item.sourceScreen} ${item.sourceRoute}`.trim(), font: 'Regular', size: 9, color: MUTED, gap: compact ? 0 : 1 }]
    : [];
  if (compact) return [{ text: `${item.label}: ${item.display}`, font: 'Regular', size: 12, color: INK, gap: 6 }, ...source];
  return [
    { text: item.label, font: 'SemiBold', size: 12, color: INK, gap: 8 },
    { text: item.display, font: 'Regular', size: 12, color: INK, gap: 2 },
    ...source,
  ];
}

/** Tables each report item is read from. Several items share a screen but not a table. */
const ITEM_TABLES: Record<string, string[]> = {
  gsc_clicks: ['seo_aeo.seo_gsc_daily_stats'],
  gsc_impressions: ['seo_aeo.seo_gsc_daily_stats'],
  gsc_daily: ['seo_aeo.seo_gsc_daily_stats'],
  organic_sessions: ['seo_ga4_property_daily'],
  ga4_channels: ['seo_ga4_channel_daily'],
  ga4_reconcile: ['seo_ga4_channel_daily', 'seo_ga4_property_daily'],
  index_rate: ['seo_gsc_url_inspections'],
  kpi11: ['seo_gsc_sitemap_snapshots'],
  kpi12: ['seo_gsc_url_inspections'],
  not_indexed: ['seo_gsc_url_inspections'],
  sitemap_compare: ['seo_agent_pages', 'seo_gsc_sitemap_urls', 'seo_gsc_sitemap_snapshots', 'seo_gsc_url_inspections'],
  cwv: ['seo_aeo.seo_cwv_snapshots'],
  issues: ['seo_aeo.seo_technical_issues', 'seo_agent_issues'],
  planned: ['seo_content_period_plans'],
  published: ['seo_aeo.seo_content'],
  indexed_articles: ['seo_gsc_url_inspections'],
  mapping: ['seo_keyword_url_map'],
  trends: ['seo_trends_snapshots'],
  top10: ['seo_agent_rank_history'],
  top100: ['seo_agent_rank_history'],
  profiles: ['seo_competitor_profiles'],
  backlinks: ['seo_backlink_snapshots'],
  domain_rank: ['seo_backlink_snapshots'],
  referring: ['seo_backlink_snapshots'],
  traffic: ['seo_competitor_traffic_snapshots'],
  gap: ['seo_keyword_gap'],
  ai_impressions: ['seo_gsc_ai_daily'],
  ai_overview: ['seo_ai_overview_checks'],
  ai_overview_sep: ['seo_ai_overview_checks'],
  audit: ['seo_agent_page_content_stats'],
  quality: ['seo_agent_page_content_stats'],
  health: ['seo_agent_page_content_stats', 'seo_aeo.seo_cwv_snapshots', 'seo_agent_geo_results'],
  acceptance: ['seo_content_acceptance_checks'],
};

export function chapterSourceLine(snapshot: FullReportSnapshot, chapter: ReportChapter): string {
  if (chapter.status === 'placeholder' || Number(chapter.id) >= 10) return 'Nguồn: — · phần tư vấn thuộc GĐ5';
  const byScreen = new Map<string, Set<string>>();
  for (const item of chapter.items) {
    if (!item.sourceScreen || item.status === 'placeholder') continue;
    const stored = snapshot.values.find((row) => row.key === item.key)?.sourceTable;
    const tables = item.key.startsWith('wf05') ? ['seo_agent_geo_results'] : ITEM_TABLES[item.key] ?? (stored ? [stored] : []);
    const set = byScreen.get(item.sourceScreen) ?? new Set<string>();
    tables.forEach((table) => set.add(table));
    byScreen.set(item.sourceScreen, set);
  }
  const list = [...byScreen].map(([screen, tables]) => `${screen} · ${tables.size ? [...tables].join(', ') : 'snapshot'}`).join('; ');
  return `Nguồn: ${list || '—'} · cập nhật ${snapshot.closedAt}`;
}

function drawBars(doc: PDFKit.PDFDocument, snapshot: FullReportSnapshot): void {
  const monthly = snapshot.sources.find((row) => row.key === 'monthly')?.payload as { gscDaily?: Array<{ clicks: number }> } | null;
  const points = monthly?.gscDaily ?? [];
  if (points.length < 2) return;
  const x = LEFT;
  const y = doc.y + 16;
  const w = 520;
  const h = 120;
  const max = Math.max(1, ...points.map((point) => point.clicks));
  doc.save().rect(x, y, w, h).strokeColor('#d5ddd8').stroke();
  points.forEach((point, index) => {
    const barW = Math.max(2, (w - 16) / points.length - 2);
    const barH = (point.clicks / max) * (h - 12);
    doc.rect(x + 8 + index * (barW + 2), y + h - 6 - barH, barW, barH).fill('#1f4d3a');
  });
  doc.restore();
  doc.y = y + h + 8;
}

export function resolvePageRefs(text: string, pageMap: Record<string, number>): string {
  return text.replace(/\{\{(ref:ch\d{2}|ref:toc)\}\}/g, (_all, key: string) => {
    const page = pageMap[key];
    return page ? `trang ${page}` : key;
  });
}
