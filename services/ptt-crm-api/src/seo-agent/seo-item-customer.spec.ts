import {
  attachSeoItemCustomers,
  formatSeoItemCustomerLabel,
  resolveSeoItemCustomer,
  siteFilterLabel,
} from './seo-item-customer';

describe('SEO Agent item customer identity', () => {
  it('keeps two customers apart when they share the same domain', () => {
    const left = resolveSeoItemCustomer({
      itemCustomerId: '11',
      siteId: 'site-a',
      siteCustomerId: '11',
      seoProjectId: '3',
      projectCustomerId: '11',
    });
    const right = resolveSeoItemCustomer({
      itemCustomerId: '22',
      siteId: 'site-b',
      siteCustomerId: '22',
      seoProjectId: '8',
      projectCustomerId: '22',
    });
    expect(left).toEqual({ status: 'ok', customerId: '11' });
    expect(right).toEqual({ status: 'ok', customerId: '22' });
    expect(formatSeoItemCustomerLabel({
      status: 'ok',
      customerId: '11',
      customerName: 'Khach Alpha',
      projectName: 'Site Alpha',
    })).toEqual({ primary: 'Khach Alpha (#11)', secondary: 'Site Alpha' });
    expect(siteFilterLabel({
      domain: 'shop.example',
      customerId: '22',
      customerName: 'Khach Beta',
    })).toBe('shop.example · Khach Beta (#22)');
    expect(siteFilterLabel({
      domain: 'shop.example',
      customerId: '22',
      customerName: 'Khach Beta',
      projectName: 'Du an mau',
      siteId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    })).toBe('shop.example · Du an mau · #aaaaaaaa · Khach Beta (#22)');
  });

  it('marks a missing site or customer link as unidentified', () => {
    expect(resolveSeoItemCustomer({
      itemCustomerId: '11',
      siteId: null,
      siteCustomerId: null,
      seoProjectId: null,
      projectCustomerId: null,
    }).status).toBe('missing');
    expect(formatSeoItemCustomerLabel({
      status: 'missing',
      customerId: null,
      customerName: null,
      projectName: null,
    }).primary).toBe('Chưa xác định khách hàng');
  });

  it('warns when the proposal, site, and project point at different customers', () => {
    const resolved = resolveSeoItemCustomer({
      itemCustomerId: '22',
      siteId: 'site-b',
      siteCustomerId: '22',
      seoProjectId: '3',
      projectCustomerId: '11',
    });
    expect(resolved.status).toBe('mismatch');
    expect(formatSeoItemCustomerLabel({
      status: 'mismatch',
      customerId: '22',
      customerName: 'Khach Beta',
      projectName: 'Site Beta',
    }).primary).toBe('Liên kết không khớp');
  });

  it('attaches CRM names in one batch and hides names outside the allowed customer set', () => {
    const rows = attachSeoItemCustomers(
      [
        {
          id: 'a',
          customer_id: '11',
          site_id: 'site-a',
          site_customer_id: '11',
          seo_project_id: '3',
          project_name: 'Site Alpha',
        },
        {
          id: 'b',
          customer_id: '22',
          site_id: 'site-b',
          site_customer_id: '22',
          seo_project_id: '3',
          project_name: 'Site Beta',
        },
      ],
      {
        customers: new Map([
          ['11', { name: 'Khach Alpha', code: 'A11' }],
          ['22', { name: 'Khach Beta', code: 'B22' }],
        ]),
        projects: new Map([
          ['3', { customerId: '11', name: 'Du an Alpha' }],
        ]),
        allowedCustomerIds: new Set(['11']),
      },
    );
    expect(rows[0].customer_label).toBe('Khach Alpha (#11)');
    expect(rows[0].customer_link_status).toBe('ok');
    expect(rows[1].customer_label).toBe('Liên kết không khớp');
    expect(rows[1].customer_name).toBeNull();
    expect(JSON.stringify(rows[1])).not.toContain('Khach Beta');
    expect(JSON.stringify(rows[1])).not.toContain('Khach Alpha');
  });
});
