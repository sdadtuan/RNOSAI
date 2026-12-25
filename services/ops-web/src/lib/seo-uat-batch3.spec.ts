import { describe, expect, it } from 'vitest';
import {
  alertTitleMatches,
  cwvCaptureMessage,
  formatAvgCtr,
  formatIctDateTime,
  kpiMetricLabel,
  pickSeoCustomerId,
  SEO_RANK_CSV_SAMPLE,
  seoTechnicalHref,
  withSeoCustomerHref,
} from './seo-uat-batch3';

describe('SEO UAT batch 3 ops-web', () => {
  it('S5-24/S5-25 keeps URL customer and routes critical links to that client', () => {
    expect(pickSeoCustomerId({ urlCustomerId: '7', currentCustomerId: '', firstClientId: 5 })).toBe('7');
    expect(pickSeoCustomerId({ urlCustomerId: null, currentCustomerId: '7', firstClientId: 5 })).toBe('7');
    expect(seoTechnicalHref(7)).toBe('/seo/technical?customer_id=7');
    expect(withSeoCustomerHref('/seo/content', { pathname: '/seo/clients/7', search: '' })).toBe(
      '/seo/content?customer_id=7',
    );
  });

  it('S5-30 preserves customer and site when switching SEO tabs', () => {
    expect(
      withSeoCustomerHref('/seo/agent', {
        search: 'customer_id=7&site_id=site-1&project_id=17',
      }),
    ).toBe('/seo/agent?customer_id=7&site_id=site-1&project_id=17');
    expect(withSeoCustomerHref('/seo/research', { customerId: '7' })).toBe('/seo/research?customer_id=7');
  });

  it('S5-22 formats GSC ratio as percent without multiplying twice', () => {
    expect(formatAvgCtr(0.2857)).toBe('28,57%');
    expect(formatAvgCtr(28.57)).toBe('28,57%');
    expect(formatAvgCtr(0)).toBe('0,00%');
    expect(formatAvgCtr(null)).toBe('—');
    expect(formatAvgCtr(undefined)).toBe('—');
  });

  it('S5-31 maps technical KPI keys to Vietnamese labels', () => {
    expect(kpiMetricLabel('gsc_clicks')).toBe('Click tìm kiếm Google (28 ngày)');
    expect(kpiMetricLabel('custom_key', 'Doanh thu organic')).toBe('Doanh thu organic');
  });

  it('S5-20 turns CWV failures into Vietnamese operator messages', () => {
    expect(cwvCaptureMessage({ captured: 0, skipped: true, reason: 'no_urls' }).tone).toBe('error');
    expect(cwvCaptureMessage({ captured: 0, errors: ['https://a.test/: pagespeed_api_key_missing'] }).text).toContain(
      'PAGESPEED_API_KEY',
    );
  });

  it('S5-07 formats workflow timestamps in ICT UTC+7', () => {
    expect(formatIctDateTime('2026-12-24T17:30:00.000Z')).toBe('25/12/2026 00:30 ICT (UTC+7)');
    expect(formatIctDateTime(null)).toBe('—');
  });

  it('S5-26 ships a rank CSV sample with required headers and two example rows', () => {
    const lines = SEO_RANK_CSV_SAMPLE.trim().split('\n');
    expect(lines[0]).toBe('phrase,position,date,url,source');
    expect(lines).toHaveLength(3);
  });

  it('S5-09 matches alert titles regardless of case, spaces and Vietnamese accents', () => {
    expect(alertTitleMatches('  Sửa   Title  ', 'sửa title')).toBe(true);
    expect(alertTitleMatches('Cảnh báo kỹ thuật', 'canh bao')).toBe(true);
    expect(alertTitleMatches('Hello', 'xyz')).toBe(false);
  });
});
