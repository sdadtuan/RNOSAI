import { describe, expect, it } from 'vitest';
import {
  SEO_STATUS_LABELS_VI,
  buildSeoWorkspaceNavGroups,
  flattenSeoWorkspaceLinks,
  formatSeoProjectLabel,
  seoClientOptionLabel,
  seoScopeStatusText,
  seoStatusLabelVi,
  withSeoWorkspaceHref,
} from './seo-uat-batch5-5';

const ALL_SEO_HREFS = [
  '/seo/hub',
  '/seo/clients',
  '/seo/research',
  '/seo/content',
  '/seo/technical',
  '/seo/reports',
  '/seo/strategy',
  '/seo/governance',
  '/seo/aeo',
  '/seo/authority',
  '/seo/ranks',
  '/seo/automations',
  '/seo/agent',
  '/seo/freshness',
  '/seo/experiments',
  '/seo/bi',
  '/seo/cms',
  '/seo/gate-a',
];

describe('SEO UAT batch 5.5 workspace', () => {
  it('groups SEO workspace nav into 5 business stages plus Advanced', () => {
    const groups = buildSeoWorkspaceNavGroups();
    expect(groups.map((group) => group.id)).toEqual([
      'profile',
      'audit',
      'plan',
      'content',
      'monitor',
      'advanced',
    ]);
    expect(groups.map((group) => group.label)).toEqual([
      '01. Hồ sơ & dữ liệu',
      '02. Audit & nghiên cứu',
      '03. Kế hoạch & KPI',
      '04. Nội dung & triển khai',
      '05. Theo dõi & báo cáo',
      'Nâng cao / Cài đặt',
    ]);

    const byId = Object.fromEntries(groups.map((group) => [group.id, group.links.map((link) => link.href)]));
    expect(byId.profile).toEqual(expect.arrayContaining(['/seo/hub', '/seo/clients']));
    expect(byId.audit).toEqual(expect.arrayContaining(['/seo/technical', '/seo/research', '/seo/aeo', '/seo/authority']));
    expect(byId.plan).toEqual(expect.arrayContaining(['/seo/strategy', '/seo/governance']));
    expect(byId.content).toEqual(expect.arrayContaining(['/seo/content', '/seo/cms', '/seo/freshness']));
    expect(byId.monitor).toEqual(expect.arrayContaining(['/seo/ranks', '/seo/reports', '/seo/agent']));
    expect(byId.advanced).toEqual(
      expect.arrayContaining(['/seo/automations', '/seo/experiments', '/seo/bi', '/seo/gate-a']),
    );

    const hrefs = flattenSeoWorkspaceLinks(groups).map((link) => link.href);
    expect(hrefs).toEqual(expect.arrayContaining(ALL_SEO_HREFS));
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it('keeps customer_id and site_id when switching workspace stages', () => {
    expect(
      withSeoWorkspaceHref('/seo/hub', {
        search: 'customer_id=7&site_id=site-1&project_id=17',
      }),
    ).toBe('/seo/hub?customer_id=7&site_id=site-1');
    expect(
      withSeoWorkspaceHref('/seo/clients', {
        pathname: '/seo/clients/7',
        search: 'site_id=site-1',
      }),
    ).toBe('/seo/clients?customer_id=7&site_id=site-1');
    expect(
      withSeoWorkspaceHref('/seo/agent', {
        search: 'customer_id=7&site_id=site-1&project_id=17&customer_name=PTT',
      }),
    ).toBe('/seo/agent?customer_id=7&site_id=site-1&project_id=17&customer_name=PTT');
    expect(withSeoWorkspaceHref('/seo/content', { customerId: '7', siteId: 'site-1' })).toBe(
      '/seo/content?customer_id=7&site_id=site-1',
    );
  });

  it('shows customer name and domain instead of raw client IDs', () => {
    expect(formatSeoProjectLabel({ name: 'PTT Store', domain: 'pttstore.com' })).toBe('PTT Store — pttstore.com');
    expect(formatSeoProjectLabel({ name: 'PTT Store', domain: 'pttstore.com', customerId: 5 })).toBe(
      'PTT Store — pttstore.com',
    );
    expect(
      formatSeoProjectLabel({
        name: 'PTT Store',
        domain: 'pttstore.com',
        customerId: 5,
        duplicateName: true,
      }),
    ).toBe('PTT Store — pttstore.com (#5)');
    expect(formatSeoProjectLabel({ name: '', domain: '', customerId: 7 })).toBe('Khách hàng #7');

    const clients = [
      { customer_id: 5, customer_name: 'PTT Store', domains: ['pttstore.com'] },
      { customer_id: 8, customer_name: 'PTT Store', domains: ['other.example'] },
      { customer_id: 9, customer_name: 'Acme', domains: ['acme.vn'] },
    ];
    expect(seoClientOptionLabel(clients[0], clients)).toBe('PTT Store — pttstore.com (#5)');
    expect(seoClientOptionLabel(clients[2], clients)).toBe('Acme — acme.vn');
    expect(seoClientOptionLabel(clients[0], clients)).not.toMatch(/Client #|Client ID/);
  });

  it('describes the active project and measurement period on the scope bar', () => {
    expect(
      seoScopeStatusText({
        name: 'PTT Store',
        domain: 'pttstore.com',
        periodLabel: '90 ngày',
      }),
    ).toBe('Đang xem: PTT Store — pttstore.com · Kỳ đo: 90 ngày');
    expect(seoScopeStatusText({ name: '', domain: '', periodLabel: '28 ngày' })).toBe(
      'Đang xem: toàn bộ dự án · Kỳ đo: 28 ngày',
    );
  });

  it('maps leftover English SEO statuses through one shared Vietnamese table', () => {
    expect(SEO_STATUS_LABELS_VI.detected).toBe('Đã phát hiện');
    expect(SEO_STATUS_LABELS_VI.in_writing).toBe('Đang viết');
    expect(SEO_STATUS_LABELS_VI.refresh_required).toBe('Cần làm mới');
    expect(SEO_STATUS_LABELS_VI.pending_review).toBe('Chờ duyệt');
    expect(SEO_STATUS_LABELS_VI.approved).toBe('Đã duyệt');
    expect(SEO_STATUS_LABELS_VI.published).toBe('Đã xuất bản');
    expect(SEO_STATUS_LABELS_VI.draft).toBe('Nháp');
    expect(SEO_STATUS_LABELS_VI.active).toBe('Đang chạy');
    expect(SEO_STATUS_LABELS_VI.archived).toBe('Lưu trữ');
    expect(seoStatusLabelVi('in_writing')).toBe('Đang viết');
    expect(seoStatusLabelVi('refresh_required')).toBe('Cần làm mới');
    expect(seoStatusLabelVi('seo_review')).toBe('Duyệt SEO');
    expect(seoStatusLabelVi('unknown_status')).toBe('unknown_status');
    expect(seoStatusLabelVi(null)).toBe('—');
  });
});
