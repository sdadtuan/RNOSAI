import { createHash } from 'crypto';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'fs';
import { isAbsolute, join, relative, resolve } from 'path';

export type TaskAttachmentInput = { name?: string; mime?: string; data_base64?: string; url?: string };

export type TaskAttachmentStored = { name: string; mime: string | null; path: string | null; url: string | null };

export const IMPL_TASK_ATTACHMENT_MAX_FILES = 10;
export const IMPL_TASK_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Base64 in JSON — reject obviously oversized bodies before decode. */
export const IMPL_TASK_ATTACHMENT_MAX_BODY_CHARS = 15 * 1024 * 1024;

const SAFE_NAME = /[^a-zA-Z0-9._-]+/g;

export class TaskAttachmentLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskAttachmentLimitError';
  }
}

export function validateTaskAttachments(items: TaskAttachmentInput[] | undefined): void {
  if (!items?.length) return;
  if (items.length > IMPL_TASK_ATTACHMENT_MAX_FILES) {
    throw new TaskAttachmentLimitError('Tối đa 10 tệp đính kèm mỗi lần gửi.');
  }
  let encodedChars = 0;
  for (const raw of items) {
    const b64 = raw.data_base64 ? String(raw.data_base64).trim() : '';
    if (b64) {
      encodedChars += b64.length;
      const buf = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (buf.length > IMPL_TASK_ATTACHMENT_MAX_BYTES) {
        throw new TaskAttachmentLimitError('Mỗi tệp đính kèm tối đa 10 MB.');
      }
    }
  }
  if (encodedChars > IMPL_TASK_ATTACHMENT_MAX_BODY_CHARS) {
    throw new TaskAttachmentLimitError('Tổng dung lượng đính kèm quá lớn.');
  }
}

export function storeTaskAttachments(
  dataRoot: string,
  taskId: number,
  items: TaskAttachmentInput[] | undefined,
): TaskAttachmentStored[] {
  validateTaskAttachments(items);
  if (!items?.length) return [];
  const dir = join(dataRoot, 'impl-tasks', String(taskId));
  mkdirSync(dir, { recursive: true });
  const out: TaskAttachmentStored[] = [];
  for (const raw of items) {
    const url = raw.url ? String(raw.url).trim() : null;
    const name = String(raw.name ?? 'file').trim().replace(SAFE_NAME, '_').slice(0, 120) || 'file';
    const mime = raw.mime ? String(raw.mime) : null;
    const b64 = raw.data_base64 ? String(raw.data_base64).trim() : '';
    if (b64) {
      const buf = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12);
      const fileName = `${hash}-${name}`;
      const rel = join('impl-tasks', String(taskId), fileName).replace(/\\/g, '/');
      writeFileSync(join(dataRoot, rel), buf);
      out.push({ name, mime, path: rel, url: null });
      continue;
    }
    out.push({ name, mime, path: null, url });
  }
  return out;
}

function escapes(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel);
}

/** Absolute file under data/impl-tasks/{taskId}, or null when the path is unsafe or missing. */
export function resolveTaskAttachmentFile(dataRoot: string, taskId: number, storedPath: string): string | null {
  const rel = String(storedPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!rel || rel.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  const prefix = `impl-tasks/${taskId}/`;
  if (!rel.startsWith(prefix)) return null;
  const root = resolve(dataRoot);
  const folder = resolve(root, 'impl-tasks', String(taskId));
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