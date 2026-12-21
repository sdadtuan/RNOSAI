import {
  GRAPH_VERSION_INVALID,
  GRAPH_VERSION_UNSET,
  GraphVersionError,
  crmGraphApiVersion,
  getGraphVersion,
  graphApiVersion,
} from './graph-version';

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

describe('getGraphVersion', () => {
  function logged(warn: jest.SpyInstance): string {
    return warn.mock.calls.map((call) => call.map((part: unknown) => String(part)).join(' ')).join('\n');
  }

  it('reads PTT_META_GRAPH_VERSION and ignores the legacy variable', () => {
    expect(getGraphVersion({ PTT_META_GRAPH_VERSION: ' v22.0 ', CRM_FACEBOOK_GRAPH_VERSION: 'v19.0' })).toBe('v22.0');
  });

  it('falls back to CRM_FACEBOOK_GRAPH_VERSION when the new variable is empty', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(getGraphVersion({ PTT_META_GRAPH_VERSION: '  ', CRM_FACEBOOK_GRAPH_VERSION: ' v23.0 ' })).toBe('v23.0');
    expect(getGraphVersion({ CRM_FACEBOOK_GRAPH_VERSION: 'v23.0' })).toBe('v23.0');
    const text = logged(warn);
    expect(text).toContain('PTT_META_GRAPH_VERSION is unset; using CRM_FACEBOOK_GRAPH_VERSION');
    expect(text).not.toContain('v23.0');
    warn.mockRestore();
  });

  it('throws graph_version_unset when both variables are missing', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => getGraphVersion({})).toThrow(GraphVersionError);
    expect(() => getGraphVersion({ PTT_META_GRAPH_VERSION: '', CRM_FACEBOOK_GRAPH_VERSION: '   ' })).toThrow(
      GraphVersionError,
    );
    try {
      getGraphVersion({});
    } catch (err) {
      expect(err).toMatchObject({ code: GRAPH_VERSION_UNSET, message: GRAPH_VERSION_UNSET });
    }
    expect(logged(warn)).toBe([GRAPH_VERSION_UNSET, GRAPH_VERSION_UNSET, GRAPH_VERSION_UNSET].join('\n'));
    warn.mockRestore();
  });

  it('throws graph_version_invalid for a bad form and does not log the value', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bad = 'not-a-version';
    expect(() => getGraphVersion({ PTT_META_GRAPH_VERSION: bad, CRM_FACEBOOK_GRAPH_VERSION: 'v22.0' })).toThrow(
      GraphVersionError,
    );
    expect(() => getGraphVersion({ CRM_FACEBOOK_GRAPH_VERSION: 'v22' })).toThrow(GraphVersionError);
    try {
      getGraphVersion({ PTT_META_GRAPH_VERSION: 'V22.0' });
    } catch (err) {
      expect(err).toMatchObject({ code: GRAPH_VERSION_INVALID, message: GRAPH_VERSION_INVALID });
    }
    const text = logged(warn);
    expect(text).toBe([GRAPH_VERSION_INVALID, GRAPH_VERSION_INVALID, GRAPH_VERSION_INVALID].join('\n'));
    expect(text).not.toContain(bad);
    expect(text).not.toContain('V22.0');
    expect(text).not.toContain('v22.0');
    warn.mockRestore();
  });
});
