import { legacyRowToNormalizedLead } from './webhook-lead.mapper';

describe('utm capture flag', () => {
  const previous = process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;

  afterEach(() => {
    if (previous === undefined) delete process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
    else process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = previous;
  });

  it('keeps the old utm object when the flag is off', () => {
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '0';
    const lead = legacyRowToNormalizedLead(
      {
        full_name: 'A',
        utm_campaign: 'c1',
        utm_source: 'meta',
        utm_medium: 'paid',
        utm_content: 'ad-9',
        utm_term: 'adset-3',
        fbclid: 'rawclick',
      },
      'client-1',
      'meta',
    );
    expect(lead.utm).toEqual({ source: 'meta', campaign: 'c1' });
    expect(lead.fields.fbclid).toBe('rawclick');
  });

  it('keeps safe utm fields and drops contact-like values when the flag is on', () => {
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '1';
    const lead = legacyRowToNormalizedLead(
      {
        full_name: 'A',
        utm_campaign: 'c1',
        utm_source: 'meta',
        utm_medium: 'paid',
        utm_content: 'lead@example.com',
        utm_term: 'adset-3',
        fbclid: 'rawclick',
      },
      'client-1',
      'meta',
    );
    expect(lead.utm).toEqual({
      source: 'meta',
      medium: 'paid',
      campaign: 'c1',
      content: null,
      term: 'adset-3',
    });
    expect(lead.fields.fbclid).toBeUndefined();
    expect(JSON.stringify(lead.utm)).not.toContain('rawclick');
    expect(JSON.stringify(lead.utm)).not.toContain('lead@example.com');
  });
});
