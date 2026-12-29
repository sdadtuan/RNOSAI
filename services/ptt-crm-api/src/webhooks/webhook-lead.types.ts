export type WebhookLeadChannel = 'meta' | 'zalo' | 'google' | 'tiktok';

export interface LegacyLeadRow {
  full_name?: string;
  name?: string;
  phone?: string;
  phone_number?: string;
  email?: string;
  source?: string;
  utm_campaign?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_content?: string;
  utm_term?: string;
  fbclid?: string;
  campaign_id?: string;
  oa_id?: string;
  need?: string;
  product_interest?: string;
  region?: string;
  meta?: Record<string, unknown>;
  external_lead_id?: string;
}

export interface NormalizedLeadPayload {
  client_id: string;
  channel: WebhookLeadChannel;
  external_lead_id: string;
  idempotency_key: string;
  occurred_at: string;
  contact: { full_name?: string | null; phone?: string | null; email?: string | null };
  fields: Record<string, string>;
  external_form_id?: string | null;
  external_campaign_id?: string | null;
  utm?: {
    source?: string | null;
    medium?: string | null;
    campaign?: string | null;
    content?: string | null;
    term?: string | null;
    fbclid?: string | null;
    campaign_id?: string | null;
    adset_id?: string | null;
    ad_id?: string | null;
    leadgen_id?: string | null;
    form_id?: string | null;
  };
  raw: Record<string, unknown>;
}

export interface WebhookParseResultBase {
  verified: boolean;
  reject_reason?: string;
  challenge?: string | number;
  leads: NormalizedLeadPayload[];
  events: Array<{ event_name: string; external_lead_id: string }>;
}
