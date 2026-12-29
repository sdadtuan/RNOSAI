import { describe, expect, it } from 'vitest';
import {
  seoAgentCustomerHref,
  seoAgentCustomerPrimary,
  seoAgentCustomerSecondary,
  seoAgentSiteOptionLabel,
} from './seo-agent-customer';

describe('SEO Agent customer display', () => {
  it('shows CRM name and id, with the SEO project underneath', () => {
    const row = {
      customer_id: '11',
      customer_label: 'Khach Alpha (#11)',
      customer_project_name: 'Site Alpha',
      customer_link_status: 'ok',
    };
    expect(seoAgentCustomerPrimary(row)).toBe('Khach Alpha (#11)');
    expect(seoAgentCustomerSecondary(row)).toBe('Site Alpha');
    expect(seoAgentCustomerHref(row)).toBe('/seo/clients/11');
  });

  it('does not link unidentified or mismatched rows to a customer page', () => {
    expect(seoAgentCustomerPrimary({ customer_link_status: 'missing' })).toBe('Chưa xác định khách hàng');
    expect(seoAgentCustomerHref({ customer_id: '11', customer_link_status: 'missing' })).toBeNull();
    expect(seoAgentCustomerPrimary({ customer_link_status: 'mismatch' })).toBe('Liên kết không khớp');
    expect(seoAgentCustomerHref({ customer_id: '22', customer_link_status: 'mismatch' })).toBeNull();
  });

  it('adds the customer name beside a duplicated domain in the site filter', () => {
    expect(seoAgentSiteOptionLabel({
      domain: 'shop.example',
      customer_id: '22',
      customer_name: 'Khach Beta',
    })).toBe('shop.example · Khach Beta (#22)');
    expect(seoAgentSiteOptionLabel({
      domain: 'shop.example',
      customer_id: '22',
      customer_name: 'Khach Beta',
      project_name: 'Du an mau',
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    })).toBe('shop.example · Du an mau · #aaaaaaaa · Khach Beta (#22)');
  });
});
