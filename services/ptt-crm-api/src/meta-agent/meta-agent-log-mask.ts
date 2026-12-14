/**
 * Mask tokens and PII before a log line or a notification payload.
 * Same labels as ptt_meta/log_mask.py: [token], [email], [phone], [redacted], [private-key].
 */

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}\b/gi;
const KV = /\b(access_token|refresh_token|password|secret|api_key)(\s*[=:]\s*)([^\s&"']+)/gi;
const SK = /\bsk-[A-Za-z0-9_\-]{8,}\b/g;
const EAA = /\bEAA[A-Za-z0-9]{8,}\b/g;
const EMAIL = /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g;
const PHONE = /(?<!\d)(?:\+84|84|0)(?:3|5|7|8|9)\d{8}(?!\d)/g;

function fresh(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags);
}

export function maskText(value: string): string {
  return value
    .replace(fresh(PRIVATE_KEY), '[private-key]')
    .replace(fresh(BEARER), '[token]')
    .replace(fresh(KV), (_match, key: string, sep: string) => `${key}${sep}[redacted]`)
    .replace(fresh(SK), '[token]')
    .replace(fresh(EAA), '[token]')
    .replace(fresh(EMAIL), '[email]')
    .replace(fresh(PHONE), '[phone]');
}

export function maskValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    return maskText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskValue(item));
  }
  if (typeof value === 'object') {
    const masked: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      masked[maskText(key)] = maskValue(item);
    }
    return masked;
  }
  return maskText(String(value));
}
