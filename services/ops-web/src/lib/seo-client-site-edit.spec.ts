import { describe, expect, it } from 'vitest';
import { changedSeoClientSiteFields, seoDomainChangeWarning } from './seo-client-site-edit';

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

  it('does not rewrite a website when only notes, markets, or contract tier change', () => {
    const original = { id: 'site-a', project_name: 'Site Alpha', domain: 'www.shop.example', industry: 'Retail' };
    expect(changedSeoClientSiteFields(original, { ...original })).toBeNull();
  });

  it('sends only the website fields that actually changed', () => {
    const original = { id: 'site-a', project_name: 'Site Alpha', domain: 'www.shop.example', industry: 'Retail' };
    expect(changedSeoClientSiteFields(original, { ...original, project_name: 'Site Alpha sua' })).toEqual({
      project_name: 'Site Alpha sua',
    });
  });
});
