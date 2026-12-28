import { describe, expect, it } from 'vitest';
import { seoDomainChangeWarning } from './seo-client-site-edit';

describe('SEO client site edit warning', () => {
  it('warns before a domain change when GSC or GA4 is connected', () => {
    expect(
      seoDomainChangeWarning({ domainChanged: true, gscConnected: true, ga4Connected: false }),
    ).toContain('GSC');
    expect(
      seoDomainChangeWarning({ domainChanged: true, gscConnected: false, ga4Connected: true }),
    ).toContain('GA4');
  });

  it('does not warn when the domain is unchanged or no connection exists', () => {
    expect(seoDomainChangeWarning({ domainChanged: false, gscConnected: true, ga4Connected: true })).toBeNull();
    expect(seoDomainChangeWarning({ domainChanged: true, gscConnected: false, ga4Connected: false })).toBeNull();
  });
});
