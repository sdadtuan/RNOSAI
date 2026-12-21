import { GraphVersionError } from '../meta-agent/graph-version';
import { resetGraphUsageForTests } from '../portal/portal-graph-usage';
import { fetchBreakdownForWindow, fetchInsightsForWindow } from './portal-meta-insights.graph';

const GRAPH_VERSION = 'v22.0';

describe('portal meta insights Graph URLs', () => {
  const originalFetch = globalThis.fetch;
  const previous = {
    ptt: process.env.PTT_META_GRAPH_VERSION,
    crm: process.env.CRM_FACEBOOK_GRAPH_VERSION,
  };

  beforeEach(() => {
    resetGraphUsageForTests();
    process.env.PTT_META_GRAPH_VERSION = GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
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
  });

  it('requests account insights with the configured version', async () => {
    const out = await fetchInsightsForWindow('dummy-insights-token', '123456789', 'campaign', '2026-01-01', '2026-01-02');
    expect(out.ok).toBe(true);
    const url = String((globalThis.fetch as jest.Mock).mock.calls[0][0]);
    expect(url).toContain(`https://graph.facebook.com/${GRAPH_VERSION}/act_123456789/insights?`);
    expect(url).not.toContain('/v21.0/');
  });

  it('requests breakdown insights with the configured version', async () => {
    const out = await fetchBreakdownForWindow(
      'dummy-insights-token',
      '123456789',
      'age',
      '2026-01-01',
      '2026-01-02',
    );
    expect(out.ok).toBe(true);
    const url = String((globalThis.fetch as jest.Mock).mock.calls[0][0]);
    expect(url).toContain(`https://graph.facebook.com/${GRAPH_VERSION}/act_123456789/insights?`);
    expect(url).toContain('breakdowns=age');
    expect(url).not.toContain('/v21.0/');
  });

  it('throws graph_version_unset and does not call Facebook when the version is missing', async () => {
    delete process.env.PTT_META_GRAPH_VERSION;
    delete process.env.CRM_FACEBOOK_GRAPH_VERSION;
    await expect(
      fetchInsightsForWindow('dummy-insights-token', '123456789', 'campaign', '2026-01-01', '2026-01-02'),
    ).rejects.toBeInstanceOf(GraphVersionError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
