import { existsSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import { maskText } from './meta-agent-log-mask';

/** Fields that never go into the PDF, same list as ptt_meta/audit_rules.py `audit_public_lines`. */
const HIDDEN = new Set(['name', 'full_name', 'lead_name', 'phone', 'email', 'sdt']);

export interface PublicFinding {
  code: string;
  severity: string;
  object_id: string;
  evidence: string;
  [extra: string]: unknown;
}

/** One masked text line per finding: `AUD-xx severity object evidence`. No names, phones or emails. */
export function publicAuditLines(findings: readonly PublicFinding[]): string[] {
  return findings.map((row) => {
    const visible = Object.fromEntries(Object.entries(row).filter(([key]) => !HIDDEN.has(key))) as PublicFinding;
    const evidence = maskText(String(visible.evidence ?? ''));
    return maskText(`${visible.code} ${visible.severity} ${visible.object_id} ${evidence}`.trim());
  });
}

function fontFile(weight: 'Regular' | 'Bold'): string {
  const name = `BeVietnamPro-${weight}.ttf`;
  const candidates = [
    join(process.cwd(), 'assets/fonts', name),
    join(process.cwd(), '../../assets/fonts', name),
    join(__dirname, '../../../../../assets/fonts', name),
    join(__dirname, '../../../../../../assets/fonts', name),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`missing font ${name}`);
  return found;
}

/** Appendix-C style list. The text is already masked; nothing else is drawn from the database. */
export function buildAuditPdf(lines: readonly string[], now: Date = new Date()): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: 'Báo cáo kiểm tra', Producer: 'RNOSAI' } });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  doc.font(fontFile('Bold')).fontSize(14).text('Báo cáo kiểm tra');
  doc.font(fontFile('Regular')).fontSize(9).text(`Xuất ngày ${now.toISOString().slice(0, 10)}`);
  doc.moveDown();
  doc.fontSize(10);
  if (lines.length === 0) doc.text('Chưa có phát hiện nào.');
  for (const line of lines) doc.text(line, { width: doc.page.width - 80 });
  doc.end();
  return done;
}
