import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve } from 'path';

export const MP_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const MP_FILE_MAX_PER_SECTION = 20;

export const MP_ALLOWED_EXT = new Set([
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'txt',
  'csv',
  'json',
  'zip',
  'mp4',
  'mov',
  'mp3',
]);

export class MpSectionFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MpSectionFileError';
  }
}

export function marketingPlanDataRoot(): string {
  return join(__dirname, '..', '..', 'data');
}

/** Busboy/Multer may store a UTF-8 multipart filename as Latin-1 code units. */
export function decodeMultipartFileName(name: string): string {
  const text = String(name ?? '').trim();
  if (!text) return text;
  const codes = [...text].map((ch) => ch.codePointAt(0) ?? 0);
  if (codes.some((code) => code > 0xff)) return text;
  if (!codes.some((code) => code >= 0x80)) return text;
  const repaired = Buffer.from(text, 'latin1').toString('utf8');
  if (!repaired || repaired.includes('\uFFFD')) return text;
  return repaired;
}

export function safeMpFileName(name: string): string {
  const base = String(name ?? '')
    .trim()
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  return base || 'file';
}

export function extOfFileName(name: string): string {
  const n = String(name ?? '').trim().toLowerCase();
  const dot = n.lastIndexOf('.');
  return dot >= 0 ? n.slice(dot + 1) : '';
}

export function assertAllowedMpFile(originalName: string, size: number): void {
  if (!Number.isFinite(size) || size <= 0) {
    throw new MpSectionFileError('Tệp rỗng.');
  }
  if (size > MP_FILE_MAX_BYTES) {
    throw new MpSectionFileError('Mỗi tệp đính kèm tối đa 50 MB.');
  }
  const ext = extOfFileName(originalName);
  if (!MP_ALLOWED_EXT.has(ext)) {
    throw new MpSectionFileError('Định dạng tệp không được hỗ trợ.');
  }
}

export function storedMpFileRel(planId: number, sectionKey: string, originalName: string, buf: Buffer): string {
  const name = safeMpFileName(originalName).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12);
  const salt = randomBytes(3).toString('hex');
  const fileName = `${hash}-${salt}-${name}`;
  return `marketing-plans/${planId}/${sectionKey}/${fileName}`;
}

export function writeMpSectionFile(input: {
  dataRoot: string;
  planId: number;
  sectionKey: string;
  originalName: string;
  buffer: Buffer;
}): { rel: string; name: string; byte_size: number } {
  const name = safeMpFileName(decodeMultipartFileName(input.originalName));
  assertAllowedMpFile(name, input.buffer.length);
  const rel = storedMpFileRel(input.planId, input.sectionKey, name, input.buffer);
  const abs = join(input.dataRoot, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, input.buffer);
  return { rel, name, byte_size: input.buffer.length };
}

function escapes(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel);
}

/** Absolute file under data/marketing-plans/{planId}/{sectionKey}, or null when unsafe/missing. */
export function resolveMpSectionFile(
  dataRoot: string,
  planId: number,
  sectionKey: string,
  storedPath: string,
): string | null {
  const rel = String(storedPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!rel || rel.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  const prefix = `marketing-plans/${planId}/${sectionKey}/`;
  if (!rel.startsWith(prefix)) return null;
  const root = resolve(dataRoot);
  const folder = resolve(root, 'marketing-plans', String(planId), sectionKey);
  const abs = resolve(root, ...rel.split('/'));
  if (escapes(folder, abs) || !existsSync(abs)) return null;
  try {
    const realFolder = realpathSync(folder);
    const realFile = realpathSync(abs);
    if (escapes(realFolder, realFile)) return null;
    return realFile;
  } catch {
    return null;
  }
}

export function deleteMpSectionFile(abs: string): void {
  try {
    unlinkSync(abs);
  } catch {
    // missing file is fine
  }
}

/** Content-Disposition that keeps the stored file name, including non-ASCII. */
export function contentDispositionAttachment(
  filename: string,
  mode: 'attachment' | 'inline' = 'attachment',
): string {
  const cleaned = String(filename ?? '').replace(/[\r\n"]/g, '').trim() || 'file';
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, '_') || 'file';
  const encoded = encodeURIComponent(cleaned).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}