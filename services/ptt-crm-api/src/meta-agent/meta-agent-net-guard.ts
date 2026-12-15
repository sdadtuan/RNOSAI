/**
 * Test helper: refuse outbound HTTP before a socket is opened.
 * Loopback is allowed. graph.facebook.com, Zalo, and any other host are not.
 * Production code must not call installNodeHttpGuard.
 */
import { createRequire } from 'module';

const nodeRequire = createRequire(__filename);
const http = nodeRequire('http') as typeof import('http');
const https = nodeRequire('https') as typeof import('https');

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/** Text-model API hosts. Blocked even if a later change allow-lists some public hosts. */
export const LLM_HOST_SUFFIXES = [
  'openai.com',
  'anthropic.com',
  'generativelanguage.googleapis.com',
  'aiplatform.googleapis.com',
  'api.groq.com',
  'api.mistral.ai',
  'api.cohere.com',
  'api.cohere.ai',
  'api.together.xyz',
  'openrouter.ai',
] as const;

export function isLlmHost(host: string): boolean {
  const text = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LLM_HOST_SUFFIXES.some((suffix) => text === suffix || text.endsWith(`.${suffix}`));
}

export class OutboundNetworkBlocked extends Error {
  readonly target: string;

  constructor(target: string) {
    super(`blocked outbound network: ${target}`);
    this.name = 'OutboundNetworkBlocked';
    this.target = target;
  }
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK.has(normalized);
}

export function assertLoopbackOrThrow(host: string): void {
  if (isLlmHost(host) || !isLoopbackHost(host)) {
    throw new OutboundNetworkBlocked(host);
  }
}

export function hostFromUrl(raw: string): string {
  return new URL(raw).hostname;
}

export function hostFromHttpRequestArgs(args: readonly unknown[]): string {
  const first = args[0];
  if (typeof first === 'string') {
    return hostFromUrl(first);
  }
  if (first instanceof URL) {
    return first.hostname;
  }
  if (first && typeof first === 'object') {
    const opts = first as { hostname?: unknown; host?: unknown; href?: unknown };
    if (typeof opts.hostname === 'string' && opts.hostname.length > 0) {
      return opts.hostname;
    }
    if (typeof opts.href === 'string' && opts.href.length > 0) {
      return hostFromUrl(opts.href);
    }
    if (typeof opts.host === 'string' && opts.host.length > 0) {
      return opts.host.split(':')[0] ?? opts.host;
    }
  }
  throw new OutboundNetworkBlocked('unknown-target');
}

export function installFetchGuard(fetchImpl: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    assertLoopbackOrThrow(hostFromUrl(raw));
    return fetchImpl(input, init);
  }) as typeof fetch;
}

type RequestFn = (...args: never[]) => unknown;

function wrapRequest(orig: RequestFn): RequestFn {
  return ((...args: never[]) => {
    assertLoopbackOrThrow(hostFromHttpRequestArgs(args as unknown[]));
    return orig(...args);
  }) as RequestFn;
}

/** Returns a function that restores http, https, and fetch. */
export function installNodeHttpGuard(): () => void {
  const origHttp = http.request;
  const origHttps = https.request;
  const origFetch = globalThis.fetch;
  (http as { request: typeof http.request }).request = wrapRequest(
    origHttp as unknown as RequestFn,
  ) as unknown as typeof http.request;
  (https as { request: typeof https.request }).request = wrapRequest(
    origHttps as unknown as RequestFn,
  ) as unknown as typeof https.request;
  if (typeof origFetch === 'function') {
    globalThis.fetch = installFetchGuard(origFetch);
  }
  return () => {
    (http as { request: typeof http.request }).request = origHttp;
    (https as { request: typeof https.request }).request = origHttps;
    globalThis.fetch = origFetch;
  };
}
