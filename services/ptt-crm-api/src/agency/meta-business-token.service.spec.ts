import { GraphVersionError } from '../meta-agent/graph-version';
import { resetGraphUsageForTests } from '../portal/portal-graph-usage';
import { MetaBusinessTokenService } from './meta-business-token.service';
import { encryptAccessToken } from './token-vault.util';

const GRAPH_VERSION = 'v22.0';
const VAULT_KEY = 'graph-version-test-vault-key';

describe('MetaBusinessTokenService Graph URLs', () => {
  const originalFetch = globalThis.fetch;
  const previous = {
    ptt: process.env.PTT_META_GRAPH_VERSION,
    crm: process.env.CRM_FACEBOOK_GRAPH_VERSION,
    vault: process.env.PTT_TOKEN_VAULT_KEY,
  };

  beforeEach(() => {
    resetGraphUsageForTests();
    process.env.PTT_META_GRAPH_VERSION = GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    process.env.PTT_TOKEN_VAULT_KEY = VAULT_KEY;
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: [] }),
    }) as never;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (previous.ptt === undefined) delete process.env.PTT_META_GRAPH_VERSION;
    else process.env.PTT_META_GRAPH_VERSION = previous.ptt;
    if (previous.crm === undefined) delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    else process.env.CRM_FACEBOOK_GRAPH_VERSION = previous.crm;
    if (previous.vault === undefined) delete process.env.PTT_TOKEN_VAULT_KEY;
    else process.env.PTT_TOKEN_VAULT_KEY = previous.vault;
  });

  function service(): MetaBusinessTokenService {
    const token = encryptAccessToken('dummy-business-token-0001');
    const repo = {
      read: jest.fn(async () => ({ token, updated_at: new Date('2026-01-01T00:00:00.000Z') })),
    };
    return new MetaBusinessTokenService(repo as never);
  }

  it('loads page tokens and the catalog with the configured version', async () => {
    const svc = service();
    await svc.pageTokens();
    await svc.catalog();
    const urls = (globalThis.fetch as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.startsWith(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts?`))).toBe(true);
    expect(urls.some((url) => url.startsWith(`https://graph.facebook.com/${GRAPH_VERSION}/me/adaccounts?`))).toBe(true);
    expect(urls.join('\n')).not.toContain('/v21.0/');
  });

  it('throws graph_version_unset and does not call Facebook when the version is missing', async () => {
    delete process.env.PTT_META_GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    await expect(service().pageTokens()).rejects.toBeInstanceOf(GraphVersionError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
