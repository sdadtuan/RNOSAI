import { extractLeadUtm, normalizeUtmText } from './utm-capture.util';

describe('utm-capture.util', () => {
  it('normalises the same fixture as the Python helper', () => {
    expect(normalizeUtmText('  Meta  ', true)).toBe('meta');
    expect(normalizeUtmText('Paid%20Social', true)).toBe('paid social');
    expect(normalizeUtmText('lead@example.com')).toBeNull();
    const extracted = extractLeadUtm({
      utm_source: ' FaceBook ',
      utm_medium: 'CPC',
      utm_campaign: 'Spring',
      utm_content: '111222333',
      utm_term: '444555666',
      fbclid: 'IwAR0abc',
    });
    expect(extracted.utm_source).toBe('facebook');
    expect(extracted.utm_medium).toBe('cpc');
    expect(extracted.meta_ad_id).toBe('111222333');
    expect(extracted.meta_adset_id).toBe('444555666');
    expect(extracted.fbclid).toBe('IwAR0abc');
  });

  it('drops contact-like UTM and keeps fbclid', () => {
    const extracted = extractLeadUtm({
      utm_source: 'META',
      utm_medium: 'Paid',
      utm_content: 'lead@example.com',
      utm_term: 'adset-3',
      fbclid: 'rawclick',
    });
    expect(extracted.utm_content).toBeNull();
    expect(extracted.utm_term).toBe('adset-3');
    expect(extracted.fbclid).toBe('rawclick');
    expect(extracted.meta_adset_id).toBeNull();
  });
});
