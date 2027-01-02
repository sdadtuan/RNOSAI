import { Injectable } from '@nestjs/common';
import { GD3_KEY_ENV, signGd3Request, type Gd3Identity } from './meta-gd3-signature';
import { studioSigningKey } from './meta-studio-signature';

export const DEFAULT_GD3_INTERNAL_URL = 'http://127.0.0.1:5056';
export const GD3_TIMEOUT_MS = 15_000;
// cr_api caps one generation, fallbacks included, at 90s (TOTAL_BUDGET_SECONDS in ptt_meta/llm_http.py).
// 20s of margin covers the database work around it and stays under the 120s nginx read timeout.
export const GD3_GENERATION_TIMEOUT_MS = 110_000;
const GENERATION_ROUTE = /^\/content-generation\/items\/[0-9a-fA-F-]{36}\/(caption|reels|variants)$/;

export function gd3TimeoutMs(method: 'GET' | 'POST', path: string): number {
  return method === 'POST' && GENERATION_ROUTE.test(path) ? GD3_GENERATION_TIMEOUT_MS : GD3_TIMEOUT_MS;
}

export interface Gd3Reply {
  status: number;
  body: unknown;
  requestId: string;
}

/**
 * One signed call to ptt_meta/cr_api.py (PTT_META_GD3_API_SIGNING_KEY, PTT_META_GD3_API_INTERNAL_URL). The identity
 * is signed with the request; nothing in `query` or `body` is trusted by the Python side. Never throws: no key is
 * 503 gd3_api_key_unset, a refused signature 502 gd3_rejected, no answer 502 gd3_unavailable.
 */
export async function forwardGd3(
  method: 'GET' | 'POST',
  path: string,
  query: Record<string, unknown>,
  body: unknown,
  who: Gd3Identity,
): Promise<Gd3Reply> {
  const requestId = who.requestId;
  const key = studioSigningKey(process.env[GD3_KEY_ENV]);
  if (!key) return { status: 503, body: { error: 'gd3_api_key_unset' }, requestId };
  const base = (process.env.PTT_META_GD3_API_INTERNAL_URL ?? DEFAULT_GD3_INTERNAL_URL).trim().replace(/\/$/, '');
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) if (typeof value === 'string') params.append(name, value);
  const qs = params.toString();
  const fullPath = `/api/v1/meta-gd3${path}${qs ? `?${qs}` : ''}`;
  const payload = method === 'POST' ? JSON.stringify(body ?? {}) : '';
  const headers: Record<string, string> = { ...signGd3Request(key, method, fullPath, payload, who) };
  if (method === 'POST') headers['content-type'] = 'application/json';
  try {
    const res = await fetch(`${base}${fullPath}`, {
      method,
      headers,
      body: method === 'POST' ? payload : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(gd3TimeoutMs(method, path)),
    });
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: 'gd3_bad_response' };
    }
    if (res.status === 401) return { status: 502, body: { error: 'gd3_rejected' }, requestId };
    return { status: res.status, body: parsed, requestId };
  } catch {
    return { status: 502, body: { error: 'gd3_unavailable' }, requestId };
  }
}

/** forwardGd3 as a provider, so a module that is not MetaGd3Module (recommendations) can call cr_api server to server. */
@Injectable()
export class Gd3InternalClient {
  forward(method: 'GET' | 'POST', path: string, query: Record<string, unknown>, body: unknown, who: Gd3Identity): Promise<Gd3Reply> {
    return forwardGd3(method, path, query, body, who);
  }
}
