import { describe, expect, it } from 'vitest';
import { seoTemplateDisplayName } from './seo-template-label';

describe('seoTemplateDisplayName', () => {
  it('drops a repeated workflow code and keeps the rest of the name', () => {
    expect(seoTemplateDisplayName('WF01', 'WF01 Crawl sitemap và audit kỹ thuật')).toBe(
      'Crawl sitemap và audit kỹ thuật',
    );
    expect(seoTemplateDisplayName('WF15', 'WF15 Thứ hạng DataForSEO')).toBe('Thứ hạng DataForSEO');
  });
});
