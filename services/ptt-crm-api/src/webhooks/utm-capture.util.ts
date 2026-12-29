/** Shared UTM / Meta ID normalisation for CRM lead capture (W4.2). Same rules as ptt_crm/utm_capture.py. */

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /(?:\+84|84|0)(?:3|5|7|8|9)\d{8}/;
const DIGITS = /^\d+$/;
const UTM_MAX = 255;
const FBCLID_MAX = 512;
const ID_MAX = 128;

export type ExtractedLeadUtm = {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  fbclid: string | null;
  meta_campaign_id: string | null;
  meta_adset_id: string | null;
  meta_ad_id: string | null;
  meta_leadgen_id: string | null;
  facebook_form_id: string | null;
};

export function utmCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.PTT_META_AGENT_UTM_CAPTURE_ENABLED ?? '')
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export function looksLikeContact(value: string): boolean {
  return EMAIL.test(value) || PHONE.test(value);
}

function decodeValue(value: string): string {
  const text = value.trim();
  if (!text) return '';
  try {
    return decodeURIComponent(text.replace(/\+/g, ' ')).trim();
  } catch {
    return text;
  }
}

export function normalizeUtmText(value: unknown, lower = false): string | null {
  if (value == null) return null;
  const text = decodeValue(String(value));
  if (!text || looksLikeContact(text)) return null;
  const next = lower ? text.toLowerCase() : text;
  return next.slice(0, UTM_MAX) || null;
}

export function normalizeFbclid(value: unknown): string | null {
  if (value == null) return null;
  const text = decodeValue(String(value));
  if (!text) return null;
  return text.slice(0, FBCLID_MAX);
}

export function normalizeMetaId(value: unknown): string | null {
  if (value == null) return null;
  const text = decodeValue(String(value));
  if (!text || !DIGITS.test(text)) return null;
  return text.slice(0, ID_MAX);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function queryFromUrl(raw: unknown): Record<string, string> {
  const text = String(raw ?? '').trim();
  if (!text) return {};
  try {
    const parsed = new URL(text.includes('://') ? text : `https://local.invalid/${text.replace(/^\//, '')}`);
    const out: Record<string, string> = {};
    parsed.searchParams.forEach((val, key) => {
      if (val) out[key] = val;
    });
    return out;
  } catch {
    return {};
  }
}

function first(...values: unknown[]): unknown {
  for (const value of values) {
    if (value == null) continue;
    if (String(value).trim()) return value;
  }
  return null;
}

export function extractLeadUtm(item: Record<string, unknown> | null | undefined): ExtractedLeadUtm {
  const row = item ?? {};
  const meta = asRecord(row.meta);
  const nestedUtm = asRecord(meta.utm);
  const raw = asRecord(row.raw);
  const rawMeta = asRecord(raw.meta);
  const webhookRawMeta = asRecord(meta.webhook_raw_meta);
  const urlFields = queryFromUrl(
    first(row.landing_url, row.page_url, row.url, meta.landing_url, meta.page_url, raw.landing_url, rawMeta.landing_url),
  );
  const sources = [row, meta, nestedUtm, webhookRawMeta, raw, rawMeta, urlFields];
  const nestedUtmMaps = [nestedUtm, asRecord(rawMeta.utm), asRecord(webhookRawMeta.utm), asRecord(row.utm)];

  const pick = (keys: string[], includeUrl = true): unknown => {
    const pool = includeUrl ? sources : sources.slice(0, -1);
    for (const key of keys) {
      for (const source of pool) {
        const value = source[key];
        if (value != null && String(value).trim()) return value;
      }
    }
    return null;
  };

  const pickUtmText = (longKey: string, shortKey: string): unknown => {
    const longVal = pick([longKey]);
    if (longVal != null && String(longVal).trim()) return longVal;
    for (const source of nestedUtmMaps) {
      const value = source[shortKey];
      if (value != null && String(value).trim()) return value;
    }
    return null;
  };

  const pickMetaId = (keys: string[], includeUrl = true): string | null => {
    const pool = includeUrl ? sources : sources.slice(0, -1);
    for (const key of keys) {
      for (const source of pool) {
        const id = normalizeMetaId(source[key]);
        if (id) return id;
      }
    }
    return null;
  };

  const content = normalizeUtmText(pickUtmText('utm_content', 'content'));
  const term = normalizeUtmText(pickUtmText('utm_term', 'term'));
  return {
    utm_source: normalizeUtmText(pickUtmText('utm_source', 'source'), true),
    utm_medium: normalizeUtmText(pickUtmText('utm_medium', 'medium'), true),
    utm_campaign: normalizeUtmText(pickUtmText('utm_campaign', 'campaign')),
    utm_content: content,
    utm_term: term,
    fbclid: normalizeFbclid(pick(['fbclid'])),
    meta_campaign_id:
      pickMetaId(['meta_campaign_id', 'campaign_id'], false) ?? pickMetaId(['meta_campaign_id', 'campaign_id']),
    meta_adset_id:
      pickMetaId(['meta_adset_id', 'adset_id', 'adgroup_id'], false) ??
      normalizeMetaId(term) ??
      pickMetaId(['meta_adset_id', 'adset_id', 'adgroup_id']),
    meta_ad_id:
      pickMetaId(['meta_ad_id', 'ad_id'], false) ?? normalizeMetaId(content) ?? pickMetaId(['meta_ad_id', 'ad_id']),
    meta_leadgen_id: pickMetaId(['meta_leadgen_id', 'facebook_leadgen_id', 'leadgen_id']),
    facebook_form_id: pickMetaId(['facebook_form_id', 'form_id']),
  };
}

export function capturedUtmObject(
  extracted: ExtractedLeadUtm,
  channel: string,
  campaignFallback: string | null,
): Record<string, string | null> {
  return {
    source: extracted.utm_source || channel,
    medium: extracted.utm_medium,
    campaign: extracted.utm_campaign || campaignFallback,
    content: extracted.utm_content,
    term: extracted.utm_term,
    fbclid: extracted.fbclid,
    campaign_id: extracted.meta_campaign_id,
    adset_id: extracted.meta_adset_id,
    ad_id: extracted.meta_ad_id,
    leadgen_id: extracted.meta_leadgen_id,
    form_id: extracted.facebook_form_id,
  };
}
