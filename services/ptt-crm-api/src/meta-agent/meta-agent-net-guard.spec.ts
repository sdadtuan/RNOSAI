import { createRequire } from 'module';
import {
  OutboundNetworkBlocked,
  assertLoopbackOrThrow,
  hostFromHttpRequestArgs,
  installFetchGuard,
  installNodeHttpGuard,
  isLlmHost,
} from './meta-agent-net-guard';

const nodeRequire = createRequire(__filename);
const http = nodeRequire('http') as typeof import('http');
const https = nodeRequire('https') as typeof import('https');

describe('meta-agent net guard', () => {
  it('blocks Graph and Zalo fetch before the inner fetch runs', async () => {
    const inner = jest.fn();
    const guarded = installFetchGuard(inner as unknown as typeof fetch);
    await expect(guarded('https://graph.facebook.com/v19.0/me')).rejects.toBeInstanceOf(
      OutboundNetworkBlocked,
    );
    await expect(guarded('https://openapi.zalo.me/v2.0/oa/getoa')).rejects.toBeInstanceOf(
      OutboundNetworkBlocked,
    );
    await expect(guarded('https://api.openai.com/v1/chat/completions')).rejects.toBeInstanceOf(
      OutboundNetworkBlocked,
    );
    expect(inner).not.toHaveBeenCalled();
  });

  it('allows loopback and blocks every other host', () => {
    expect(() => assertLoopbackOrThrow('127.0.0.1')).not.toThrow();
    expect(() => assertLoopbackOrThrow('localhost')).not.toThrow();
    expect(() => assertLoopbackOrThrow('::1')).not.toThrow();
    expect(() => assertLoopbackOrThrow('graph.facebook.com')).toThrow(OutboundNetworkBlocked);
    expect(() => assertLoopbackOrThrow('1.1.1.1')).toThrow(OutboundNetworkBlocked);
    expect(isLlmHost('api.openai.com')).toBe(true);
    expect(isLlmHost('api.anthropic.com')).toBe(true);
    expect(() => assertLoopbackOrThrow('api.openai.com')).toThrow(OutboundNetworkBlocked);
  });

  it('blocks https.request and restores the originals', () => {
    const origHttps = https.request;
    const origHttp = http.request;
    const origFetch = globalThis.fetch;
    const restore = installNodeHttpGuard();
    try {
      expect(https.request).not.toBe(origHttps);
      expect(() => https.request({ hostname: 'graph.facebook.com', port: 443 })).toThrow(
        OutboundNetworkBlocked,
      );
      expect(hostFromHttpRequestArgs(['https://openapi.zalo.me/v2.0/oa/getoa'])).toBe(
        'openapi.zalo.me',
      );
    } finally {
      restore();
    }
    expect(https.request).toBe(origHttps);
    expect(http.request).toBe(origHttp);
    expect(globalThis.fetch).toBe(origFetch);
  });
});
