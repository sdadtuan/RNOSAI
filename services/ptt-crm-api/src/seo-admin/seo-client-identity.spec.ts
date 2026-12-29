import {
  collectSeoCustomerIds,
  resolveSeoClientIdentity,
  type SeoAgentSiteIdentity,
  type SeoProjectIdentity,
  type SeoSettingsIdentity,
} from './seo-client-identity';

const site = (over: Partial<SeoAgentSiteIdentity> & Pick<SeoAgentSiteIdentity, 'customer_id'>): SeoAgentSiteIdentity => ({
  project_id: null,
  seo_project_id: null,
  project_name: '',
  domain: '',
  industry: '',
  market_code: '',
  active: true,
  ...over,
});

describe('SEO client identity', () => {
  it('uses the SEO Agent project name and domain when settings are empty', () => {
    const identity = resolveSeoClientIdentity({
      customerId: 11,
      settings: null,
      sites: [
        site({
          customer_id: 11,
          seo_project_id: 3,
          project_name: 'Site Alpha',
          domain: 'shop.example',
        }),
      ],
      projects: [{ id: 3, customer_id: 11, name: 'Site Alpha' }],
      crmName: 'Khach Alpha',
    });
    expect(identity.customer_name).toBe('Site Alpha');
    expect(identity.domains).toEqual(['shop.example']);
    expect(identity.settings_ok).toBe(true);
    expect(identity.customer_name).not.toMatch(/SEO Client #/);
  });

  it('falls back to the CRM customer name when the project name is missing', () => {
    const identity = resolveSeoClientIdentity({
      customerId: 11,
      settings: null,
      sites: [site({ customer_id: 11, domain: 'shop.example', project_name: '  ' })],
      projects: [{ id: 3, customer_id: 11, name: '' }],
      crmName: 'Khach Alpha',
    });
    expect(identity.customer_name).toBe('Khach Alpha');
    expect(identity.domains).toEqual(['shop.example']);
  });

  it('does not mix two customers that share the same website domain', () => {
    const sites: SeoAgentSiteIdentity[] = [
      site({
        customer_id: 11,
        seo_project_id: 3,
        project_name: 'Site Alpha',
        domain: 'shop.example',
      }),
      site({
        customer_id: 22,
        seo_project_id: 3,
        project_name: 'Site Alpha',
        domain: 'shop.example',
        industry: 'Spa',
      }),
    ];
    const projects: SeoProjectIdentity[] = [
      { id: 3, customer_id: 11, name: 'Site Alpha' },
      { id: 8, customer_id: 22, name: 'Du an Beta' },
    ];
    const alpha = resolveSeoClientIdentity({
      customerId: 11,
      settings: null,
      sites,
      projects,
      crmName: 'Khach Alpha',
    });
    const beta = resolveSeoClientIdentity({
      customerId: 22,
      settings: null,
      sites,
      projects,
      crmName: 'Khach Beta',
    });
    expect(alpha.customer_name).toBe('Site Alpha');
    expect(alpha.industry).toBe('');
    expect(beta.industry).toBe('Spa');
    expect(beta.customer_name).toBe('Site Alpha');
    expect(beta.customer_name).not.toBe('Du an Beta');
  });

  it('keeps every website of one customer and ignores another customer site', () => {
    const identity = resolveSeoClientIdentity({
      customerId: 11,
      settings: null,
      sites: [
        site({ customer_id: 11, project_name: 'Site Alpha', domain: 'shop.example' }),
        site({ customer_id: 11, project_name: 'Blog Alpha', domain: 'blog.shop.example' }),
        site({ customer_id: 22, project_name: 'Other', domain: 'other.example' }),
      ],
      projects: [],
      crmName: 'Khach Alpha',
    });
    expect(identity.domains.slice().sort()).toEqual(['blog.shop.example', 'shop.example']);
    expect(identity.domains).not.toContain('other.example');
    expect(identity.customer_name).toContain('Site Alpha');
    expect(identity.customer_name).toContain('Blog Alpha');
  });

  it('uses seo_projects and settings when the customer has no Agent website', () => {
    const identity = resolveSeoClientIdentity({
      customerId: 22,
      settings: {
        customer_id: 22,
        domains: ['blog.shop.example'],
        markets: ['VN'],
        industry: 'Spa',
        contract_tier: 'standard',
      },
      sites: [site({ customer_id: 11, domain: 'shop.example', project_name: 'Site Alpha' })],
      projects: [{ id: 8, customer_id: 22, name: 'Du an Beta' }],
      crmName: 'Khach Beta',
    });
    expect(identity.customer_name).toBe('Du an Beta');
    expect(identity.domains).toEqual(['blog.shop.example']);
    expect(identity.industry).toBe('Spa');
  });

  it('includes Agent customers that have a website and no settings row', () => {
    const ids = collectSeoCustomerIds({
      settings: [] as SeoSettingsIdentity[],
      projects: [{ id: 3, customer_id: 11, name: 'Site Alpha' }],
      sites: [
        site({ customer_id: 11, domain: 'shop.example' }),
        site({ customer_id: 33, domain: 'new.example', project_name: 'New Site' }),
      ],
    });
    expect(ids).toEqual([11, 33]);
  });

  it('uses the Agent website domain and industry when settings already have older values', () => {
    const identity = resolveSeoClientIdentity({
      customerId: 11,
      settings: {
        customer_id: 11,
        domains: ['edited.shop.example'],
        markets: ['VN'],
        industry: 'Retail',
        contract_tier: 'standard',
      },
      sites: [site({ customer_id: 11, domain: 'shop.example', project_name: 'Site Alpha', industry: 'Spa' })],
      projects: [],
      crmName: 'Khach Alpha',
    });
    expect(identity.domains).toEqual(['shop.example']);
    expect(identity.industry).toBe('Spa');
    expect(identity.customer_name).toBe('Site Alpha');
  });
});
