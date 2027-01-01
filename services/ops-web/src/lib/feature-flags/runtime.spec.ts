import { afterEach, describe, expect, it } from 'vitest';
import { setRuntimeFlags, uiFlagEnabled } from './runtime';

afterEach(() => {
  setRuntimeFlags(null);
});

describe('uiFlagEnabled public env', () => {
  it('locks unknown NEXT_PUBLIC values off even when the runtime flag is on', () => {
    setRuntimeFlags({ PTT_META_AGENT_CONTENT_PLANNING_ENABLED: { enabled: true, source: 'db' } });
    for (const raw of ['disabled', 'STOP', 'falsee']) {
      expect(uiFlagEnabled(raw, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', false)).toBe(false);
    }
  });

  it('still uses the runtime value when the public env is unset or blank', () => {
    setRuntimeFlags({ PTT_META_AGENT_CONTENT_PLANNING_ENABLED: { enabled: true, source: 'db' } });
    expect(uiFlagEnabled(undefined, 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', false)).toBe(true);
    expect(uiFlagEnabled('  ', 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', false)).toBe(true);
  });
});
