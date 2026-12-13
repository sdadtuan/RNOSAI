import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownLite } from './markdown-lite';

function html(source: string): string {
  return renderToStaticMarkup(createElement(MarkdownLite, { source }));
}

describe('MarkdownLite', () => {
  it('renders headings, lists, emphasis and https links', () => {
    const out = html('## Tiêu đề\n\nMột **đoạn** và [PTT](https://pttads.vn).\n\n- mục một\n- mục hai');
    expect(out).toContain('<h2>Tiêu đề</h2>');
    expect(out).toContain('<strong>đoạn</strong>');
    expect(out).toContain('href="https://pttads.vn"');
    expect(out).toContain('<li>mục một</li>');
    expect(out).not.toContain('dangerouslySetInnerHTML');
  });

  it('drops non-http links and highlights the verify marker', () => {
    const out = html('[nội bộ](/mau) và javascript:alert(1) [CẦN XÁC MINH]');
    expect(out).not.toContain('href="/mau"');
    expect(out).not.toContain('href="javascript:');
    expect(out).toContain('[CẦN XÁC MINH]');
    expect(out).toContain('need-verify');
  });
});
