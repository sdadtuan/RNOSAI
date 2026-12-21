import { parsePageAllowlist } from './fb-page-allowlist.util';
import { GraphVersionError } from '../meta-agent/graph-version';
import { buildFacebookAuthUrl, exchangeFacebookCode } from './facebook-oauth.util';

const GRAPH_VERSION = 'v22.0';

describe('facebook oauth', () => {
  const previous = {
    ptt: process.env.PTT_META_GRAPH_VERSION,
    crm: process.env.CRM_FACEBOOK_GRAPH_VERSION,
  };

  beforeEach(() => {
    process.env.PTT_META_GRAPH_VERSION = GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
  });

  afterEach(() => {
    if (previous.ptt === undefined) delete process.env.PTT_META_GRAPH_VERSION;
    else process.env.PTT_META_GRAPH_VERSION = previous.ptt;
    if (previous.crm === undefined) delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    else process.env.CRM_FACEBOOK_GRAPH_VERSION = previous.crm;
  });

  it('builds dialog URL without ads_management', () => {
    const url = buildFacebookAuthUrl({
      appId: 'app-1',
      redirectUri: 'https://api.example/cb',
      state: 'st-1',
    });
    expect(url).toContain(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`);
    expect(url).not.toContain('v21.0');
    expect(url).toContain('pages_manage_posts');
    expect(url).toContain('pages_read_engagement');
    expect(url).not.toMatch(/ads_management/);
  });

  it('exchanges code, picks allowlisted page, never returns user token to caller shape with extra secrets', async () => {
    const fetchFn = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'USER_TOKEN', expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: '999', access_token: 'PAGE_TOKEN', name: 'Other' }, { id: '555', access_token: 'PAGE_OK', name: 'PTT Ads' }],
        }),
      });
    const out = await exchangeFacebookCode(
      {
        code: 'abc',
        redirectUri: 'https://api.example/cb',
        appId: 'app-1',
        appSecret: 'sec',
        allowlist: parsePageAllowlist('555'),
      },
      fetchFn,
    );
    expect(out).toEqual({
      page_id: '555',
      access_token: 'PAGE_OK',
      expires_at: expect.any(Date),
    });
    expect(JSON.stringify(out)).not.toMatch(/USER_TOKEN/);
    const tokenUrl = String(fetchFn.mock.calls[0][0]);
    const accountsUrl = String(fetchFn.mock.calls[1][0]);
    expect(tokenUrl).toContain(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
    expect(accountsUrl).toContain(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`);
    expect(tokenUrl).not.toContain('v21.0');
    expect(accountsUrl).not.toContain('v21.0');
  });

  it('uses CRM_FACEBOOK_GRAPH_VERSION when the new variable is empty', () => {
    delete process.env.PTT_META_GRAPH_VERSION;
    process.env.CRM_FACEBOOK_GRAPH_VERSION = 'v23.0';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const url = buildFacebookAuthUrl({ appId: 'app-1', redirectUri: 'https://api.example/cb', state: 'st-1' });
    expect(url).toContain('https://www.facebook.com/v23.0/dialog/oauth');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('v23.0');
    warn.mockRestore();
  });

  it('throws graph_version_unset before any Facebook call when no version is configured', async () => {
    delete process.env.PTT_META_GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    const fetchFn = jest.fn();
    expect(() => buildFacebookAuthUrl({ appId: 'app-1', redirectUri: 'https://api.example/cb', state: 'st-1' })).toThrow(
      GraphVersionError,
    );
    await expect(
      exchangeFacebookCode(
        { code: 'c', redirectUri: 'https://x', appId: 'a', appSecret: 's', allowlist: parsePageAllowlist('555') },
        fetchFn,
      ),
    ).rejects.toMatchObject({ code: 'graph_version_unset', message: 'graph_version_unset' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects page outside allowlist', async () => {
    const fetchFn = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'U', expires_in: 60 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: '999', access_token: 'P' }] }) });
    await expect(
      exchangeFacebookCode(
        { code: 'c', redirectUri: 'https://x', appId: 'a', appSecret: 's', allowlist: parsePageAllowlist('555') },
        fetchFn,
      ),
    ).rejects.toMatchObject({ message: 'page_not_allowlisted' });
  });
});
