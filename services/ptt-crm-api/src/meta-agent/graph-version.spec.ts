import { GRAPH_VERSION_UNSET, graphApiVersion } from './graph-version';

describe('graphApiVersion', () => {
  it('returns null when the variable is missing or invalid', () => {
    expect(graphApiVersion({})).toBeNull();
    expect(graphApiVersion({ PTT_META_GRAPH_VERSION: 'latest' })).toBeNull();
    expect(graphApiVersion({ CRM_FACEBOOK_GRAPH_VERSION: 'v21.0' })).toBeNull();
    expect(GRAPH_VERSION_UNSET).toBe('graph_version_unset');
  });

  it('reads only PTT_META_GRAPH_VERSION', () => {
    expect(graphApiVersion({ PTT_META_GRAPH_VERSION: 'v22.0', CRM_FACEBOOK_GRAPH_VERSION: 'v21.0' })).toBe(
      'v22.0',
    );
    expect(graphApiVersion({ PTT_META_GRAPH_VERSION: ' v21.0 ' })).toBe('v21.0');
  });
});
