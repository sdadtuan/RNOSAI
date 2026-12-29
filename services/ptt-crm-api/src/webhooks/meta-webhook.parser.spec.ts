import { createHmac } from 'crypto';
import {
  legacyRowToNormalizedLead,
  parseFacebookWebhookJson,
  parseFacebookWebhookPayload,
  parseMetaWebhook,
  verifyFacebookSignature,
} from './meta-webhook.parser';

describe('meta-webhook.parser', () => {
  it('verifyFacebookSignature accepts sha256', () => {
    const body = Buffer.from('{"object":"page"}');
    const secret = 'test-secret';
    const digest = createHmac('sha256', secret).update(body).digest('hex');
    expect(verifyFacebookSignature(body, `sha256=${digest}`, [secret])).toBe(true);
  });

  it('hub subscribe challenge when verify token matches', async () => {
    const out = await parseMetaWebhook({
      headers: {},
      rawBody: Buffer.alloc(0),
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': 'tok-123',
        'hub.challenge': '999',
      },
      clientId: '',
      config: {
        verifyToken: 'tok-123',
        appSecrets: [],
        pageAccessToken: '',
        graphApiVersion: 'v19.0',
      },
    });
    expect(out.verified).toBe(true);
    expect(out.challenge).toBe('999');
  });

  it('normalizes direct lead payload', async () => {
    const payload = {
      full_name: 'Test User',
      phone: '0901111222',
      email: 'a@example.com',
      meta: { facebook_leadgen_id: '123' },
    };
    const body = Buffer.from(JSON.stringify(payload));
    const out = await parseMetaWebhook({
      headers: { 'x-hub-signature-256': 'sha256=skip' },
      rawBody: body,
      query: {},
      clientId: '550e8400-e29b-41d4-a716-446655440000',
      config: {
        verifyToken: '',
        appSecrets: [],
        pageAccessToken: '',
        graphApiVersion: 'v19.0',
      },
    });
    expect(out.verified).toBe(true);
    expect(out.leads).toHaveLength(1);
    expect(out.leads[0].external_lead_id).toBe('123');
    expect(out.leads[0].client_id).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('legacyRowToNormalizedLead builds idempotency key', () => {
    const lead = legacyRowToNormalizedLead(
      {
        full_name: 'A',
        phone: '090',
        meta: { facebook_leadgen_id: 'fb-1' },
        source: 'facebook',
      },
      'client-1',
    );
    expect(lead.channel).toBe('meta');
    expect(lead.idempotency_key).toHaveLength(64);
  });

  it('parseFacebookWebhookJson handles invalid json', () => {
    expect(parseFacebookWebhookJson(Buffer.from('not-json'))).toEqual({});
  });

  it('keeps Graph lead fields unchanged when UTM capture is off', async () => {
    const previous = process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '0';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ field_data: [{ name: 'full_name', values: ['A'] }], ad_id: '11' }),
    });
    const original = global.fetch;
    global.fetch = fetchMock as never;
    try {
      const { fetchFacebookLeadFromGraph } = await import('./meta-webhook.parser');
      await fetchFacebookLeadFromGraph('999', {
        verifyToken: '',
        appSecrets: [],
        pageAccessToken: 'tok',
        graphApiVersion: 'v19.0',
      });
      expect(String(fetchMock.mock.calls[0][0])).toContain('fields=id,created_time,field_data');
      expect(String(fetchMock.mock.calls[0][0])).not.toContain('ad_id');
    } finally {
      global.fetch = original;
      if (previous === undefined) delete process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
      else process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = previous;
    }
  });

  it('asks Graph for Lead Ads IDs and stores webhook ad ids when UTM capture is on', async () => {
    const previous = process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '1';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        field_data: [{ name: 'full_name', values: ['A'] }],
        ad_id: '11',
        adset_id: '22',
        campaign_id: '33',
        form_id: '44',
      }),
    });
    const original = global.fetch;
    global.fetch = fetchMock as never;
    try {
      const { fetchFacebookLeadFromGraph } = await import('./meta-webhook.parser');
      const row = await fetchFacebookLeadFromGraph('999', {
        verifyToken: '',
        appSecrets: [],
        pageAccessToken: 'tok',
        graphApiVersion: 'v19.0',
      });
      expect(String(fetchMock.mock.calls[0][0])).toContain('ad_id,adset_id,campaign_id,form_id');
      expect(row.meta?.ad_id).toBe('11');
      expect(row.meta?.adset_id).toBe('22');
      expect(row.meta?.campaign_id).toBe('33');
      const payload = {
        entry: [
          {
            changes: [
              {
                field: 'leadgen',
                value: { leadgen_id: '999', page_id: '1', form_id: 'F', ad_id: '11', adgroup_id: '22', campaign_id: '33' },
              },
            ],
          },
        ],
      };
      const rows = await parseFacebookWebhookPayload(payload, {
        verifyToken: '',
        appSecrets: [],
        pageAccessToken: 'tok',
        graphApiVersion: 'v19.0',
      });
      expect(rows[0].meta?.ad_id).toBe('11');
      expect(rows[0].meta?.adset_id).toBe('22');
    } finally {
      global.fetch = original;
      if (previous === undefined) delete process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED;
      else process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = previous;
    }
  });

  it('parseFacebookWebhookPayload pending when no graph token', async () => {
    const payload = {
      entry: [
        {
          changes: [{ field: 'leadgen', value: { leadgen_id: '999', page_id: '1', form_id: 'F' } }],
        },
      ],
    };
    const rows = await parseFacebookWebhookPayload(payload, {
      verifyToken: '',
      appSecrets: [],
      pageAccessToken: '',
      graphApiVersion: 'v19.0',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].meta?.facebook_leadgen_id).toBe('999');
  });
});
