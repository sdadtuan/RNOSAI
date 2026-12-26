import { describe, expect, it } from 'vitest';
import { displaySeoAlertTitle, translateSeoJobError } from './seo-uat-batch5';

describe('SEO UAT batch 5 ops-web', () => {
  it('shows Vietnamese staff copy for WF09 SERP and integer failures', () => {
    expect(translateSeoJobError('serp_scrape_denied')).toMatch(/không cào|SERP|Google/i);
    expect(translateSeoJobError('invalid input syntax for type integer')).toMatch(/số nguyên|không hợp lệ/i);
    expect(displaySeoAlertTitle('Bước lỗi: serp_scrape_denied')).toMatch(/không cào|SERP|Google/i);
    expect(displaySeoAlertTitle('Bước lỗi: invalid input syntax for type integer')).toMatch(/số nguyên|không hợp lệ/i);
    expect(displaySeoAlertTitle('WF04 click drop')).toBe('WF04 click drop');
  });
});
