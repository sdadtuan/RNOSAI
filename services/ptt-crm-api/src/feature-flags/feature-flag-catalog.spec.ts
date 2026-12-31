import { normalizePilotTargetIds } from './feature-flag-catalog';

describe('pilot target ids', () => {
  it('accepts ASCII digits and rejects other characters', () => {
    expect(normalizePilotTargetIds(['123', ' 456 '])).toEqual(['123', '456']);
    expect(normalizePilotTargetIds([])).toEqual([]);
    expect(() => normalizePilotTargetIds(['12a'])).toThrow('pilot_target_ids_invalid');
    expect(() => normalizePilotTargetIds('123')).toThrow('pilot_target_ids_invalid');
  });
});
