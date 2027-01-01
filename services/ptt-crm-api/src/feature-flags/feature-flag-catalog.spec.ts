import { flagsDependingOn, normalizePilotTargetIds } from './feature-flag-catalog';
import { envFlagDecision } from './feature-flag-overlay';

describe('pilot target ids', () => {
  it('accepts ASCII digits and rejects other characters', () => {
    expect(normalizePilotTargetIds(['123', ' 456 '])).toEqual(['123', '456']);
    expect(normalizePilotTargetIds([])).toEqual([]);
    expect(() => normalizePilotTargetIds(['12a'])).toThrow('pilot_target_ids_invalid');
    expect(() => normalizePilotTargetIds('123')).toThrow('pilot_target_ids_invalid');
  });
});

describe('flag env decision and cascade', () => {
  it('treats only blank env as unset and locks unknown values off', () => {
    expect(envFlagDecision(undefined)).toBe('unset');
    expect(envFlagDecision('')).toBe('unset');
    expect(envFlagDecision('  ')).toBe('unset');
    expect(envFlagDecision('disabled')).toBe('locked_off');
    expect(envFlagDecision('STOP')).toBe('locked_off');
    expect(envFlagDecision('falsee')).toBe('locked_off');
    expect(envFlagDecision('1')).toBe('on');
  });

  it('lists transitive dependents for executor and compliance', () => {
    expect(flagsDependingOn('PTT_META_AGENT_EXECUTOR_ENABLED')).toEqual(
      expect.arrayContaining([
        'PTT_META_AGENT_L2_AUTO_ENABLED',
        'PTT_META_AGENT_L3_PLAYBOOKS_ENABLED',
        'PTT_META_AGENT_GD3_REAL_WRITE_ENABLED',
      ]),
    );
    expect(flagsDependingOn('PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED')).toEqual(
      expect.arrayContaining([
        'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED',
        'PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED',
        'PTT_META_AGENT_CONTENT_KILL_K6_ENABLED',
      ]),
    );
  });
});
