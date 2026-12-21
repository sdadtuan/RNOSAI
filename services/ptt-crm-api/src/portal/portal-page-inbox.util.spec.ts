import { Logger } from '@nestjs/common';
import { GraphVersionError } from '../meta-agent/graph-version';
import { resetGraphUsageForTests } from './portal-graph-usage';
import {
  facebookSendError,
  logFacebookSendError,
  pullFacebookPage,
  redactGraphErrorText,
  sendFacebookText,
} from './portal-page-inbox.util';

const GRAPH_VERSION = 'v22.0';
const previousGraphEnv = {
  ptt: process.env.PTT_META_GRAPH_VERSION,
  crm: process.env.CRM_FACEBOOK_GRAPH_VERSION,
};

beforeEach(() => {
  resetGraphUsageForTests();
  process.env.PTT_META_GRAPH_VERSION = GRAPH_VERSION;
  delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
});

afterEach(() => {
  if (previousGraphEnv.ptt === undefined) delete process.env.PTT_META_GRAPH_VERSION;
  else process.env.PTT_META_GRAPH_VERSION = previousGraphEnv.ptt;
  if (previousGraphEnv.crm === undefined) delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
  else process.env.CRM_FACEBOOK_GRAPH_VERSION = previousGraphEnv.crm;
});

describe('facebookSendError', () => {
  it('maps 24h window code 10 / subcode 2018278', () => {
    const text = facebookSendError({
      message: 'This message is sent outside of allowed window.',
      code: 10,
      error_subcode: 2018278,
    });
    expect(text).toBe('Quá 24 giờ kể từ tin cuối của khách, Facebook không cho gửi tin thường.');
  });

  it('maps recipient who is not an app role user', () => {
    const text = facebookSendError({
      message: 'The user is not admins, developers or testers of the app, and the app is live.',
      code: 10,
    });
    expect(text).toBe(
      'Người nhận chưa có vai trò trong app (quản trị/nhà phát triển/tester). Khi pages_messaging chưa được duyệt quyền nâng cao, chỉ nhắn được cho những người này.',
    );
  });

  it('maps code 10 / subcode 2018300 when another app controls the thread', () => {
    const text = facebookSendError({
      message: 'Cannot send message because another app is currently controlling this thread.',
      code: 10,
      error_subcode: 2018300,
    });
    expect(text).toContain('Hộp thư Meta');
    expect(text).toContain('giữ quyền trả lời');
  });

  it('maps another-app thread-control text even without a subcode', () => {
    const text = facebookSendError({
      message: 'This Person cannot reply because another app controls this conversation',
      code: 10,
    });
    expect(text).toContain('Hộp thư Meta');
  });

  it('maps code 27 / subcode 2018464 when conversation routing is off', () => {
    const text = facebookSendError({
      message: 'thread control not supported until Conversation Routing enabled',
      code: 27,
      error_subcode: 2018464,
    });
    expect(text).toContain('Định tuyến cuộc trò chuyện');
    expect(text).toContain('Conversation Routing');
  });

  it('falls back to a generic message with Facebook codes when code 10 has no permission text', () => {
    const text = facebookSendError({
      message: 'Temporary send failure',
      code: 10,
      error_subcode: 12345,
    });
    expect(text).toBe('Facebook không nhận tin này. (10/12345)');
    expect(text).not.toContain('quyền nâng cao');
  });

  it('maps expired token code 190', () => {
    const text = facebookSendError({
      message: 'The session has expired. Please get a new access token.',
      code: 190,
    });
    expect(text).toContain('hết hạn');
    expect(text).toContain('190');
  });

  it('maps code 10/200 pages_messaging as Advanced Access, not a generic token message', () => {
    const text = facebookSendError({
      message: 'Requires pages_messaging permission to manage the object',
      code: 200,
    });
    expect(text).toContain('pages_messaging chưa được duyệt quyền nâng cao');
    expect(text).not.toContain('Token của Page chưa đủ quyền');
  });

  it('maps bare code 10 the same way', () => {
    expect(facebookSendError({ code: 10, message: 'Application does not have permission for this action' })).toContain(
      'quyền nâng cao',
    );
  });
});

describe('redactGraphErrorText / logFacebookSendError', () => {
  it('redacts tokens and logs code, subcode, fbtrace_id without the token', () => {
    const raw = 'token=EAABxyzTOKEN123 access_token=EAABsecret Bearer EAAG123fail pages_messaging';
    const redacted = redactGraphErrorText(raw);
    expect(redacted).not.toMatch(/EAA[A-Za-z0-9]{4,}/);
    expect(redacted).not.toContain('EAABsecret');
    expect(redacted).toContain('<redacted>');

    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    logFacebookSendError(
      {
        message: 'Requires pages_messaging. token=EAAGSHOULDNOTAPPEAR',
        code: 200,
        error_subcode: 0,
        fbtrace_id: 'AbCtrace1',
      },
      { httpStatus: 400 },
    );
    expect(warn).toHaveBeenCalled();
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('code=200');
    expect(line).toContain('fbtrace=AbCtrace1');
    expect(line).toContain('http=400');
    expect(line).not.toContain('EAAGSHOULDNOTAPPEAR');
    warn.mockRestore();
  });
});

describe('sendFacebookText', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns the specific Vietnamese error and logs the raw Graph fields', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: {
          message: 'Requires pages_messaging permission to manage the object',
          code: 200,
          error_subcode: 0,
          fbtrace_id: 'TraceXYZ',
        },
      }),
    }) as never;

    const out = await sendFacebookText('111', 'EAAG_dummy_token_value', '222', 'hello');
    const url = String((globalThis.fetch as jest.Mock).mock.calls[0][0]);
    expect(url).toBe(`https://graph.facebook.com/${GRAPH_VERSION}/111/messages`);
    expect(url).not.toContain('EAAG_dummy_token_value');
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error).toContain('pages_messaging chưa được duyệt quyền nâng cao');
    }
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('code=200');
    expect(line).toContain('fbtrace=TraceXYZ');
    expect(line).not.toContain('EAAG_dummy_token_value');
    warn.mockRestore();
  });

  it('throws graph_version_unset and does not call Facebook when the version is missing', async () => {
    delete process.env.PTT_META_GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    globalThis.fetch = jest.fn() as never;
    await expect(sendFacebookText('111', 'tok', '222', 'hello')).rejects.toBeInstanceOf(GraphVersionError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('pullFacebookPage', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('requests leads and conversations with the configured Graph version', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: [] }),
    }) as never;
    const out = await pullFacebookPage('111', 'dummy-page-token', { mode: 'incremental' });
    expect(out.leadError).toBe('');
    expect(out.messageError).toBe('');
    const urls = (globalThis.fetch as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.startsWith(`https://graph.facebook.com/${GRAPH_VERSION}/111/leadgen_forms?`))).toBe(
      true,
    );
    expect(urls.some((url) => url.startsWith(`https://graph.facebook.com/${GRAPH_VERSION}/111/conversations?`))).toBe(
      true,
    );
    expect(urls.join('\n')).not.toContain('/v21.0/');
  });

  it('surfaces graph_version_unset and does not call Facebook when the version is missing', async () => {
    delete process.env.PTT_META_GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    globalThis.fetch = jest.fn() as never;
    const out = await pullFacebookPage('111', 'dummy-page-token', { mode: 'incremental' });
    expect(out.leadError).toBe('graph_version_unset');
    expect(out.messageError).toBe('graph_version_unset');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
