import { cooldownLabel, learningLabel } from './audit-display';

describe('audit display', () => {
  it('keeps a missing learning field as UNKNOWN', () => {
    expect(learningLabel(null)).toContain('UNKNOWN');
    expect(learningLabel('SUCCESS')).toBe('SUCCESS');
  });

  it('shows cooldown only when a timestamp exists', () => {
    expect(cooldownLabel(null)).toContain('Chưa có');
    expect(cooldownLabel('2026-12-08T00:00:00Z')).toContain('2026-12-08');
  });
});
