import { existsSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import PptxGenJS from 'pptxgenjs';
import { WeeklyReportModel } from './seo-report.util';

function fontRoots(): string[] {
  return [
    join(__dirname, '../assets/fonts'),
    join(__dirname, '../../assets/fonts'),
    join(process.cwd(), 'assets/fonts'),
    join(process.cwd(), 'src/assets/fonts'),
    join(process.cwd(), '../../assets/fonts'),
  ];
}

export function resolveReportFont(weight: 'Regular' | 'SemiBold' | 'Bold', roots = fontRoots()): string {
  const name = `BeVietnamPro-${weight}.ttf`;
  const found = roots.map((root) => join(root, name)).find((path) => existsSync(path));
  if (!found) {
    throw new Error(`Thiếu font ${name}. Thư mục assets/fonts không có trong bản build.`);
  }
  return found;
}

function shown(value: number | null, suffix = ''): string {
  return value == null ? 'chưa có' : `${value}${suffix}`;
}

export function reportKpiRows(report: WeeklyReportModel): Array<{ label: string; value: string }> {
  return [
    { label: 'Đề xuất chờ duyệt', value: shown(report.pending) },
    { label: 'Đề xuất đã duyệt', value: report.approved == null ? 'chưa có' : `${report.approved} / ${report.total ?? 'chưa có'}` },
    { label: 'Vị trí trung bình', value: shown(report.avgRank) },
    { label: 'Top 10', value: shown(report.top10) },
    { label: 'Nhắc thương hiệu trên AI', value: report.mentionRate == null ? 'chưa có' : `${report.mentionRate}%` },
    { label: 'Trích dẫn domain', value: report.citeRate == null ? 'chưa có' : `${report.citeRate}%` },
    { label: 'Cảnh báo critical', value: String(report.critical) },
    { label: 'Cảnh báo high', value: String(report.high) },
  ];
}

export function renderWeeklyReportPdf(report: WeeklyReportModel): Promise<Buffer> {
  const regular = resolveReportFont('Regular');
  const bold = resolveReportFont('Bold');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.registerFont('BeVietnamPro', regular);
    doc.registerFont('BeVietnamPro-Bold', bold);
    const width = doc.page.width - 96;
    doc.font('BeVietnamPro-Bold').fontSize(18).fillColor('#17692f').text(report.title, { width });
    doc.moveDown(0.3);
    doc.font('BeVietnamPro').fontSize(11).fillColor('#243027');
    doc.text(`Khách hàng: ${report.customerName}`, { width });
    doc.text(`Site: ${report.domain}`, { width });
    doc.text(`Kỳ: ${report.periodFrom} – ${report.periodTo} (thứ Hai – Chủ nhật, giờ UTC+7)`, { width });
    doc.moveDown(0.6);
    doc.font('BeVietnamPro-Bold').fontSize(13).fillColor('#17692f').text('Chỉ số', { width });
    doc.moveDown(0.3);
    const rows = reportKpiRows(report);
    const boxW = (width - 12) / 2;
    const boxH = 46;
    const origin = doc.y;
    rows.forEach((row, index) => {
      const col = index % 2;
      const line = Math.floor(index / 2);
      const x = 48 + col * (boxW + 12);
      const y = origin + line * (boxH + 8);
      doc.roundedRect(x, y, boxW, boxH, 4).lineWidth(0.6).strokeColor('#c9c2b2').stroke();
      doc.font('BeVietnamPro').fontSize(9).fillColor('#5c675c').text(row.label, x + 8, y + 8, { width: boxW - 16, height: 14, lineBreak: false });
      doc.font('BeVietnamPro-Bold').fontSize(12).fillColor('#243027').text(row.value, x + 8, y + 24, { width: boxW - 16, height: 16, lineBreak: false });
    });
    doc.y = origin + Math.ceil(rows.length / 2) * (boxH + 8) + 8;
    doc.font('BeVietnamPro-Bold').fontSize(13).fillColor('#17692f').text('Cảnh báo trong tuần', 48, doc.y, { width });
    doc.moveDown(0.3);
    doc.font('BeVietnamPro').fontSize(11).fillColor('#243027');
    if (!report.alerts.length) doc.text('Không có cảnh báo trong tuần.', { width });
    else report.alerts.slice(0, 12).forEach((alert) => doc.text(`• [${alert.severity}] ${alert.text}`, { width }));
    doc.moveDown(0.5);
    doc.font('BeVietnamPro-Bold').fontSize(13).fillColor('#17692f').text('Thứ hạng', { width });
    doc.moveDown(0.3);
    doc.font('BeVietnamPro').fontSize(11).fillColor('#243027');
    if (!report.ranks.length) doc.text('chưa có', { width });
    else report.ranks.slice(0, 12).forEach((row) => doc.text(`• ${row.keyword}: ${row.rank ?? 'ngoài top'}`, { width }));
    doc.moveDown(0.6);
    doc.font('BeVietnamPro').fontSize(9).fillColor('#5c675c').text('Báo cáo chỉ để theo dõi. Mọi thay đổi trên website vẫn qua Cursor và cần “OK deploy”. Không có số click hay lượt hiển thị khi chưa có dữ liệu Search Console.', { width });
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
  cover.addText(report.title, { x: 0.6, y: 2.0, w: 12, h: 0.9, fontSize: 28, bold: true, color: '17692F', fit: 'shrink' });
  cover.addText(`${report.customerName}\n${report.domain}\n${report.periodFrom} – ${report.periodTo}`, {
    x: 0.6, y: 3.1, w: 11, h: 1.2, fontSize: 16, color: '243027',
  });
  cover.addText('Duyệt trong CRM chỉ ghi nhận. Không sửa website.', { x: 0.6, y: 4.6, w: 11, h: 0.4, fontSize: 14, color: '5C675C' });
  const body = pptx.addSlide();
  body.background = { color: 'F3EFE6' };
  body.addText('Chỉ số tuần', { x: 0.5, y: 0.28, w: 12, h: 0.42, fontSize: 22, bold: true, color: '17692F' });
  const table = reportKpiRows(report).map((row) => [
    { text: row.label, options: { color: '243027', fontSize: 14 } },
    { text: row.value, options: { color: '17692F', fontSize: 14, bold: true } },
  ]);
  body.addTable(table, {
    x: 0.5, y: 0.9, w: 12.2, h: 5.8,
    colW: [7.2, 5],
    border: [{ pt: 0, color: 'F3EFE6' }, { pt: 0, color: 'F3EFE6' }, { pt: 0, color: 'F3EFE6' }, { pt: 0, color: 'F3EFE6' }],
    fontFace: 'Calibri',
    valign: 'middle',
  });
  const alerts = pptx.addSlide();
  alerts.background = { color: 'F3EFE6' };
  alerts.addText('Cảnh báo và thứ hạng', { x: 0.5, y: 0.28, w: 12, h: 0.42, fontSize: 22, bold: true, color: '17692F' });
  const alertLines = report.alerts.length
    ? report.alerts.slice(0, 8).map((alert) => `• [${alert.severity}] ${alert.text}`)
    : ['Không có cảnh báo trong tuần.'];
  const rankLines = report.ranks.length
    ? report.ranks.slice(0, 8).map((row) => `• ${row.keyword}: ${row.rank ?? 'ngoài top'}`)
    : ['Thứ hạng: chưa có'];
  alerts.addText([...alertLines, '', ...rankLines].join('\n'), {
    x: 0.5, y: 0.9, w: 12.2, h: 6.0, fontSize: 16, color: '243027', valign: 'top', fit: 'shrink',
  });
  const out = await pptx.write({ outputType: 'nodebuffer' });
  return Buffer.isBuffer(out) ? out : Buffer.from(out as ArrayBuffer);
}
