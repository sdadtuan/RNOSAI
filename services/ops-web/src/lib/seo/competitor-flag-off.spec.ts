import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seoCompetitorEnabled } from './flags';

describe('GĐ2 competitor flag', () => {
  it('defaults off and keeps the authority page gated', () => {
    const previous = process.env.NEXT_PUBLIC_SEO_COMPETITOR_ENABLED;
    delete process.env.NEXT_PUBLIC_SEO_COMPETITOR_ENABLED;
    expect(seoCompetitorEnabled()).toBe(false);
    if (previous === undefined) delete process.env.NEXT_PUBLIC_SEO_COMPETITOR_ENABLED;
    else process.env.NEXT_PUBLIC_SEO_COMPETITOR_ENABLED = previous;
    const page = readFileSync(resolve(__dirname, '../../app/seo/authority/page.tsx'), 'utf8');
    expect(page).toContain('seoCompetitorEnabled');
    expect(page).toContain('competitorTab');
    expect(page).toContain('Avg DR');
    expect(page).toContain('Authority Console');
  });
});
