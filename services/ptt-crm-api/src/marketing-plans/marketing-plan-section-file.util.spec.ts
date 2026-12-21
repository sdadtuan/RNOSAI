import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertAllowedMpFile,
  contentDispositionAttachment,
  decodeMultipartFileName,
  deleteMpSectionFile,
  MP_FILE_MAX_BYTES,
  MpSectionFileError,
  resolveMpSectionFile,
  safeMpFileName,
  writeMpSectionFile,
} from './marketing-plan-section-file.util';

describe('marketing-plan-section-file.util', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mp-files-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects empty, oversized, and disallowed types', () => {
    expect(() => assertAllowedMpFile('a.pdf', 0)).toThrow(MpSectionFileError);
    expect(() => assertAllowedMpFile('a.pdf', MP_FILE_MAX_BYTES + 1)).toThrow(/50 MB/);
    expect(() => assertAllowedMpFile('payload.exe', 12)).toThrow(/Định dạng/);
    expect(() => assertAllowedMpFile('ke-hoach.pdf', 12)).not.toThrow();
  });

  it('sanitizes names and writes under data/marketing-plans/{id}/{section}', () => {
    const stored = writeMpSectionFile({
      dataRoot: root,
      planId: 71,
      sectionKey: 'brief',
      originalName: 'Kế hoạch Q1?.pdf',
      buffer: Buffer.from('%PDF-test'),
    });
    expect(stored.name).toBe('Kế hoạch Q1-.pdf');
    expect(stored.rel.startsWith('marketing-plans/71/brief/')).toBe(true);
    expect(stored.byte_size).toBe(Buffer.from('%PDF-test').length);
    const abs = resolveMpSectionFile(root, 71, 'brief', stored.rel);
    expect(abs).toBeTruthy();
    expect(readFileSync(abs!).toString()).toBe('%PDF-test');
  });

  it('rejects path traversal and mismatched section when resolving', () => {
    const stored = writeMpSectionFile({
      dataRoot: root,
      planId: 71,
      sectionKey: 'brief',
      originalName: 'ok.pdf',
      buffer: Buffer.from('hello'),
    });
    expect(resolveMpSectionFile(root, 71, 'research', stored.rel)).toBeNull();
    expect(resolveMpSectionFile(root, 72, 'brief', stored.rel)).toBeNull();
    expect(resolveMpSectionFile(root, 71, 'brief', 'marketing-plans/71/brief/../brief/ok.pdf')).toBeNull();
    expect(resolveMpSectionFile(root, 71, 'brief', '/etc/passwd')).toBeNull();
  });

  it('deletes a resolved file and keeps Content-Disposition readable', () => {
    const stored = writeMpSectionFile({
      dataRoot: root,
      planId: 8,
      sectionKey: 'budget',
      originalName: 'báo cáo.xlsx',
      buffer: Buffer.from('xlsx'),
    });
    const abs = resolveMpSectionFile(root, 8, 'budget', stored.rel)!;
    deleteMpSectionFile(abs);
    expect(resolveMpSectionFile(root, 8, 'budget', stored.rel)).toBeNull();
    const header = contentDispositionAttachment('báo cáo.xlsx');
    expect(header).toContain("filename*=UTF-8''");
    expect(header).toContain('%');
  });

  it('repairs latin-1 mojibake filenames and falls back safely', () => {
    const raw = Buffer.from('báo.pdf', 'utf8').toString('latin1');
    expect(decodeMultipartFileName(raw)).toBe('báo.pdf');
    expect(safeMpFileName('a/b\\c?:*.pdf')).toBe('a-b-c---.pdf');
    const outside = join(root, 'other.txt');
    writeFileSync(outside, 'nope');
    deleteMpSectionFile(outside);
  });
});