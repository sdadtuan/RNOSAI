import { extractLeadUtm, normalizeUtmText } from './utm-capture.util';
import { legacyRowToNormalizedLead } from './webhook-lead.mapper';
import { preparedLeadToCreateBody } from './webhook-nest-ingest.util';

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

  it('reads mapper short keys after preparedLeadToCreateBody when C18 is on', () => {
    const previous = process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '1';
    try {
      const lead = legacyRowToNormalizedLead(
        {
          full_name: 'Web Lead',
          phone: '0901000001',
          utm_source: 'fb',
          utm_medium: 'cpc',
          utm_campaign: 'Spring',
          utm_content: '321',
          utm_term: '654',
          source: 'website',
        },
        'client-1',
        'meta',
      );
      const body = preparedLeadToCreateBody(lead);
      const extracted = extractLeadUtm({
        ...(body as unknown as Record<string, unknown>),
        meta: body.meta ?? {},
        campaign_id: /^\d+$/.test(String(body.campaign_id ?? '')) ? body.campaign_id : undefined,
      });
      expect(extracted.utm_source).toBe('fb');
      expect(extracted.utm_medium).toBe('cpc');
      expect(extracted.utm_campaign).toBe('Spring');
      expect(extracted.utm_content).toBe('321');
      expect(extracted.utm_term).toBe('654');
    } finally {
      if (previous === undefined) delete process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
      else process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = previous;
    }
  });

  it('keeps Lead Ads ids and utm text from mapper short keys', () => {
    const previous = process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '1';
    try {
      const lead = legacyRowToNormalizedLead(
        {
          full_name: 'Ads Lead',
          phone: '0901000002',
          utm_source: 'facebook',
          utm_medium: 'paid',
          utm_campaign: 'Spring',
          utm_content: '12001',
          utm_term: '23001',
          fbclid: 'ads-click',
          meta: {
            facebook_leadgen_id: '9001',
            ad_id: '12001',
            adset_id: '23001',
            campaign_id: '33001',
          },
        },
        'client-1',
        'meta',
      );
      const body = preparedLeadToCreateBody(lead);
      const extracted = extractLeadUtm({
        ...(body as unknown as Record<string, unknown>),
        meta: body.meta ?? {},
      });
      expect(extracted.utm_source).toBe('facebook');
      expect(extracted.utm_campaign).toBe('Spring');
      expect(extracted.fbclid).toBe('ads-click');
      expect(extracted.meta_ad_id).toBe('12001');
      expect(extracted.meta_adset_id).toBe('23001');
      expect(extracted.meta_leadgen_id).toBe('9001');
    } finally {
      if (previous === undefined) delete process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
      else process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = previous;
    }
  });

  it('uses numeric campaign_id from the landing URL when body campaign_id is a name', () => {
    const extracted = extractLeadUtm({
      campaign_id: 'Spring',
      utm_campaign: 'Spring',
      landing_url: 'https://landing.example/x?campaign_id=33001&ad_id=12001&adset_id=23001',
      meta: { utm: { campaign: 'Spring' } },
    });
    expect(extracted.utm_campaign).toBe('Spring');
    expect(extracted.meta_campaign_id).toBe('33001');
    expect(extracted.meta_ad_id).toBe('12001');
    expect(extracted.meta_adset_id).toBe('23001');
  });
});
