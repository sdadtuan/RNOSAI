import { GRAPH_VERSION_UNSET, crmGraphApiVersion, graphApiVersion } from './graph-version';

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
    expect(graphApiVersion({ PTT_META_GRAPH_VERSION: '' })).toBeNull();
  });

  it('CRM callers fall back to the legacy variable and warn', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(crmGraphApiVersion({ CRM_FACEBOOK_GRAPH_VERSION: 'v21.0' })).toBe('v21.0');
    expect(crmGraphApiVersion({ PTT_META_GRAPH_VERSION: '', CRM_FACEBOOK_GRAPH_VERSION: '' })).toBeNull();
    expect(crmGraphApiVersion({})).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
