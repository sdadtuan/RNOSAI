import { DEFAULT_GRAPH_API_VERSION, graphApiVersion } from './graph-version';

describe('graph API version', () => {
  it('defaults to v19.0', () => {
    expect(DEFAULT_GRAPH_API_VERSION).toBe('v19.0');
    expect(graphApiVersion({})).toBe('v19.0');
  });

  it('prefers PTT_META_GRAPH_VERSION and still accepts the legacy name', () => {
    expect(graphApiVersion({ PTT_META_GRAPH_VERSION: 'v22.0', CRM_FACEBOOK_GRAPH_VERSION: 'v21.0' })).toBe(
      'v22.0',
    );
    expect(graphApiVersion({ CRM_FACEBOOK_GRAPH_VERSION: 'v21.0' })).toBe('v21.0');
    expect(graphApiVersion({ PTT_META_GRAPH_VERSION: 'latest' })).toBe('v19.0');
  });
});
