import PDFDocument from 'pdfkit';
import { resolveReportFont } from './seo-report-file';
import { buildFullReportModel, FullReportModel } from './seo-report-full.model';
import { FullReportSnapshot } from './seo-report-full.types';

const PAGE: [number, number] = [1280, 720];
const LEFT = 48;
const WIDTH = 1184;
const BOTTOM = 660;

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
        if (doc.y + need + 36 > BOTTOM) addPage();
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
        for (const item of chapter.items) {
          ensure(36);
          doc.font('SemiBold').fontSize(12).fillColor('#1c2421').text(item.label, LEFT, doc.y + 8, { width: WIDTH });
          doc.font('Regular').fontSize(12).text(item.display, LEFT, doc.y + 2, { width: WIDTH });
          if (item.sourceScreen) {
            doc.font('Regular').fontSize(9).fillColor('#5c6b66').text(`Nguồn: ${item.sourceScreen} ${item.sourceRoute}`, LEFT, doc.y + 1, { width: WIDTH });
          }
        }
        for (const note of chapter.notes) {
          ensure(24);
          doc.font('Regular').fontSize(11).fillColor('#1c2421').text(note, LEFT, doc.y + 6, { width: WIDTH });
        }
        if (chapter.id === '08') {
          const content = snapshot.sources.find((row) => row.key === 'content')?.payload as { audit?: Array<{ url?: string; qualityScore?: number }> } | null;
          for (const row of content?.audit ?? []) {
            ensure(18);
            doc.font('Regular').fontSize(10).fillColor('#1c2421').text(`${row.url || 'URL'} · điểm ${row.qualityScore ?? 'Chưa có dữ liệu'}`, LEFT, doc.y + 2, { width: WIDTH });
          }
        }
        const placeholder = chapter.status === 'placeholder' || Number(chapter.id) >= 10;
        const screen = chapter.items.find((item) => item.sourceScreen && item.sourceScreen !== 'GĐ5')?.sourceScreen;
        const source = placeholder ? null : snapshot.sources.find((row) => row.screen === screen)
          ?? (screen === 'MH07' ? snapshot.sources.find((row) => row.key === 'content') : null)
          ?? (screen === 'MH03' ? snapshot.sources.find((row) => row.key === 'monthly') : null)
          ?? null;
        ensure(28);
        doc.font('Regular').fontSize(9).fillColor('#5c6b66').text(
          placeholder
            ? 'Nguồn: — · phần tư vấn thuộc GĐ5'
            : `Nguồn: ${source?.screen || screen || '—'} · ${source?.table || 'snapshot'} · cập nhật ${snapshot.closedAt}`,
          LEFT,
          doc.y + 10,
          { width: WIDTH },
        );
        if (chapter.id === '04') drawBars(doc, snapshot);
        addPage();
      }
      mark('ref:limits');
      doc.font('Bold').fontSize(20).fillColor('#1f4d3a').text('Giới hạn dữ liệu', LEFT, 48, { width: WIDTH });
      const openLimits = limits.filter((row) => !row.passed);
      if (openLimits.length === 0) {
        doc.font('Regular').fontSize(12).fillColor('#1c2421').text('Không có cảnh báo hoặc lỗi đối soát.', LEFT, doc.y + 8, { width: WIDTH });
      } else {
        for (const row of openLimits) {
          ensure(24);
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
