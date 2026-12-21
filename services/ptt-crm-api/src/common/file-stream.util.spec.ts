import { ensureUtf8Mime, isMarkdownFile, renderMarkdownHtml } from './file-stream.util';

describe('file-stream.util', () => {
  it('adds charset=utf-8 to text/* and application/json without duplicating', () => {
    expect(ensureUtf8Mime('text/markdown')).toBe('text/markdown; charset=utf-8');
    expect(ensureUtf8Mime('text/plain')).toBe('text/plain; charset=utf-8');
    expect(ensureUtf8Mime('application/json')).toBe('application/json; charset=utf-8');
    expect(ensureUtf8Mime('text/csv; charset=utf-8')).toBe('text/csv; charset=utf-8');
    expect(ensureUtf8Mime('application/pdf')).toBe('application/pdf');
    expect(ensureUtf8Mime('application/octet-stream', 'notes.md')).toBe('text/plain; charset=utf-8');
  });

  it('detects markdown files by mime or extension', () => {
    expect(isMarkdownFile('text/markdown', 'a.txt')).toBe(true);
    expect(isMarkdownFile('application/octet-stream', 'ai-task-110-deliverable.md')).toBe(true);
    expect(isMarkdownFile('application/pdf', 'report.pdf')).toBe(false);
  });

  it('renders clean UTF-8 HTML with escaped raw HTML and Vietnamese text intact', () => {
    const md = [
      '# Kế hoạch triển khai Trà Sữa Béo',
      '',
      'Nội dung **đậm** và <script>alert(1)</script>',
      '',
      '- [x] Hoàn thiện bộ nhận diện',
      '- [ ] Chạy quảng cáo Facebook',
      '',
      '```ts',
      'const x = 1 < 2;',
      '```',
    ].join('\n');
    const html = renderMarkdownHtml(md, 'ai-task-110-deliverable.md');
    expect(html).toContain('<meta charset="utf-8" />');
    expect(html).toContain('<h1>Kế hoạch triển khai Trà Sữa Béo</h1>');
    expect(html).toContain('<strong>đậm</strong>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('type="checkbox" disabled checked');
    expect(html).toContain('Tải file gốc (.md)');
  });
});
