import { brandKbEnabled, decideKbApproval } from './brand-kb.util';

describe('brand kb approval', () => {
  it('stays off unless the flag is on', () => {
    expect(brandKbEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(brandKbEnabled({ PTT_META_AGENT_BRAND_KB_ENABLED: '1' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it('refuses the creator and a person without the cap', () => {
    expect(
      decideKbApproval({
        creatorId: 'maker',
        approverId: 'maker',
        caps: ['kb_source:approve'],
        sessionTenant: 't',
        resourceTenant: 't',
      }).error,
    ).toBe('creator_cannot_approve');
    expect(
      decideKbApproval({
        creatorId: 'maker',
        approverId: 'checker',
        caps: ['client_portal:read'],
        sessionTenant: 't',
        resourceTenant: 't',
      }).error,
    ).toBe('role_denied');
    expect(
      decideKbApproval({
        creatorId: 'maker',
        approverId: 'checker',
        caps: ['kb_source:approve'],
        sessionTenant: 't',
        resourceTenant: 't',
      }).allowed,
    ).toBe(true);
  });
});
