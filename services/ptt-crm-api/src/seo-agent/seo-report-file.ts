import { existsSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import PptxGenJS from 'pptxgenjs';
import { WeeklyReportModel } from './seo-report.util';

function fontPath(): string | null {
  const candidates = [
    join(__dirname, '../../../../assets/fonts/BeVietnamPro-Regular.ttf'),
    join(process.cwd(), 'assets/fonts/BeVietnamPro-Regular.ttf'),
    join(process.cwd(), '../../assets/fonts/BeVietnamPro-Regular.ttf'),
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

export function renderWeeklyReportPdf(report: WeeklyReportModel): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const font = fontPath();
    if (font) doc.font(font);
    doc.fontSize(18).fillColor('#17692f').text(report.title);
    doc.moveDown(0.4);
    doc.fontSize(11).fillColor('#243027').text(report.markdown, { width: 500 });
    doc.end();
  });
}

export async function renderWeeklyReportPptx(report: WeeklyReportModel): Promise<Buffer> {
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: 'SEO_16x9', width: 13.333, height: 7.5 });
  pptx.layout = 'SEO_16x9';
  pptx.author = 'PTT CRM';
  pptx.title = report.title;
  const cover = pptx.addSlide();
  cover.background = { color: 'F3EFE6' };
  cover.addText(report.title, { x: 0.6, y: 2.2, w: 12, h: 1.2, fontSize: 32, bold: true, color: '17692F' });
  cover.addText('Duyệt trong CRM chỉ ghi nhận. Không sửa website.', { x: 0.6, y: 3.6, w: 10, h: 0.4, fontSize: 14, color: '243027' });
  const body = pptx.addSlide();
  body.background = { color: 'F3EFE6' };
  body.addText('Chỉ số tuần', { x: 0.5, y: 0.35, w: 12, h: 0.45, fontSize: 22, bold: true, color: '17692F' });
  const kpi = Object.entries(report.kpis).map(([key, value]) => `${key}: ${value}`).join('\n');
  body.addText(`${kpi}\n\n${report.markdown.slice(0, 900)}`, { x: 0.5, y: 1.0, w: 12, h: 5.8, fontSize: 14, color: '243027' });
  const out = await pptx.write({ outputType: 'nodebuffer' });
  return Buffer.isBuffer(out) ? out : Buffer.from(out as ArrayBuffer);
}
