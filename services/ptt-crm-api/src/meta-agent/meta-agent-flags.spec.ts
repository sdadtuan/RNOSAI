import { Test } from '@nestjs/testing';
import {
  META_AGENT_CONTENT_FLAG_CATALOG,
  META_AGENT_CONTENT_UI_FLAGS,
  META_AGENT_FLAG_CATALOG,
  META_AGENT_GD3_UI_FLAGS,
  META_AGENT_KILL_K0,
  agentFlagEnabled,
  contentFlagEnabled,
  contentFlagNames,
  gd3FlagNames,
  isAgentFlagName,
  killK0Engaged,
} from './meta-agent-flags';
import { MetaAgentFlagsModule } from './meta-agent-flags.module';
import { MetaAgentFlagsService } from './meta-agent-flags.service';

describe('meta-agent-flags', () => {
  it('defaults every catalog flag to OFF', () => {
    expect(META_AGENT_FLAG_CATALOG.length).toBeGreaterThan(0);
    for (const flag of META_AGENT_FLAG_CATALOG) {
      expect(isAgentFlagName(flag.name)).toBe(true);
      expect(agentFlagEnabled(flag.name, () => undefined)).toBe(false);
    }
  });

  it('does not treat a legacy or unknown name as an agent flag', () => {
    expect(agentFlagEnabled('PTT_META_ALERTS_ENABLED', () => '1')).toBe(false);
    expect(agentFlagEnabled('PTT_META_AGENT_NOT_A_REAL_FLAG_ENABLED', () => '1')).toBe(false);
    expect(isAgentFlagName('PTT_META_ALERTS_ENABLED')).toBe(false);
  });

  it('accepts only 1/true/yes/on', () => {
    const name = 'PTT_META_AGENT_GATEWAY_ENABLED';
    for (const raw of ['1', 'true', 'TRUE', 'yes', 'on', '  On  ']) {
      expect(agentFlagEnabled(name, () => raw)).toBe(true);
    }
    for (const raw of ['0', 'false', 'no', 'off', '', ' ', '2', 'maybe']) {
      expect(agentFlagEnabled(name, () => raw)).toBe(false);
    }
  });

  describe('GĐ3 flags (D0)', () => {
    const GD3_SERVER = [
      'PTT_META_AGENT_CR_CORE_ENABLED',
      'PTT_META_AGENT_KILL_SWITCH_ENABLED',
      'PTT_META_AGENT_BREAKERS_ENABLED',
      'PTT_META_AGENT_WRITE_GATEWAY_ENABLED',
      'PTT_META_AGENT_POLICY_LIVE_ENABLED',
      'PTT_META_AGENT_CR_APPROVAL_ENABLED',
      'PTT_META_AGENT_EXECUTOR_ENABLED',
      'PTT_META_AGENT_ROLLBACK_ENABLED',
      'PTT_META_AGENT_TOKEN_ROTATION_ENABLED',
      'PTT_META_AGENT_L2_AUTO_ENABLED',
      'PTT_META_AGENT_L3_PLAYBOOKS_ENABLED',
      'PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED',
      'PTT_META_AGENT_EXPERIMENTS_ENABLED',
      'PTT_META_AGENT_AUDIENCES_ENABLED',
      'PTT_META_AGENT_BANDIT_ENABLED',
    ];
    const UI = 'NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED';

    it('lists exactly 16 names: 15 server flags in batch D and one page flag', () => {
      expect([...gd3FlagNames()].sort()).toEqual([...GD3_SERVER, UI].sort());
      expect(META_AGENT_GD3_UI_FLAGS).toEqual([UI]);
      const dNames = META_AGENT_FLAG_CATALOG.filter((f) => f.batch.startsWith('D')).map((f) => f.name);
      expect(dNames.sort()).toEqual([...GD3_SERVER].sort());
    });

    it('defaults OFF and each flag turns on by its own variable only', () => {
      for (const name of GD3_SERVER) {
        expect(agentFlagEnabled(name, () => undefined)).toBe(false);
        expect(agentFlagEnabled(name, () => '0')).toBe(false);
        const env: Record<string, string> = { [name]: '1' };
        const read = (key: string) => env[key];
        expect(agentFlagEnabled(name, read)).toBe(true);
        for (const other of GD3_SERVER.filter((o) => o !== name)) {
          expect(agentFlagEnabled(other, read)).toBe(false);
        }
        expect(killK0Engaged(read)).toBe(false);
      }
      expect(agentFlagEnabled(UI, () => '1')).toBe(false);
    });

    it('KILL_K0 defaults to not engaged and accepts only 1/true/yes/on', () => {
      expect(META_AGENT_KILL_K0).toBe('PTT_META_AGENT_KILL_K0');
      expect(killK0Engaged(() => undefined)).toBe(false);
      for (const raw of ['0', '', 'off', '2']) expect(killK0Engaged(() => raw)).toBe(false);
      for (const raw of ['1', 'true', ' YES ', 'on']) expect(killK0Engaged(() => raw)).toBe(true);
    });
  });

  describe('Content Agent flags (E0)', () => {
    const CONTENT_SERVER = [
      'PTT_META_AGENT_CONTENT_PLANNING_ENABLED',
      'PTT_META_AGENT_CONTENT_GENERATION_ENABLED',
      'PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED',
      'PTT_META_AGENT_ASSET_GENERATION_ENABLED',
      'PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED',
      'PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED',
      'PTT_META_AGENT_CONTENT_APPROVAL_ENABLED',
      'PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED',
      'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED',
      'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED',
      'PTT_META_AGENT_CONTENT_KILL_K6_ENABLED',
      'PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED',
      'PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED',
      'PTT_META_AGENT_CONTENT_ENGAGEMENT_ENABLED',
      'PTT_META_AGENT_CONTENT_AUTO_REPLY_ENABLED',
    ];
    const CONTENT_UI = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';

    it('lists exactly 14 server flags in batch TC and one page flag, all matching the name rule', () => {
      expect(META_AGENT_CONTENT_FLAG_CATALOG.map((f) => f.name)).toEqual(CONTENT_SERVER);
      expect(new Set(CONTENT_SERVER).size).toBe(15);
      expect(META_AGENT_CONTENT_UI_FLAGS).toEqual([CONTENT_UI]);
      expect(contentFlagNames()).toEqual([...CONTENT_SERVER, CONTENT_UI]);
      for (const flag of META_AGENT_CONTENT_FLAG_CATALOG) {
        expect(isAgentFlagName(flag.name)).toBe(true);
        expect(flag.batch).toMatch(/^TC\d+$/);
      }
    });

    it('defaults OFF and each flag turns on by its own variable only', () => {
      for (const name of CONTENT_SERVER) {
        expect(contentFlagEnabled(name, () => undefined)).toBe(false);
        for (const raw of ['0', 'false', 'off', '', '2']) expect(contentFlagEnabled(name, () => raw)).toBe(false);
        const env: Record<string, string> = { [name]: '1' };
        const read = (key: string) => env[key];
        expect(contentFlagEnabled(name, read)).toBe(true);
        for (const other of CONTENT_SERVER.filter((o) => o !== name)) {
          expect(contentFlagEnabled(other, read)).toBe(false);
        }
      }
      expect(contentFlagEnabled(CONTENT_UI, () => '1')).toBe(false);
      expect(contentFlagEnabled('PTT_META_AGENT_CONTENT_NOT_A_FLAG_ENABLED', () => '1')).toBe(false);
    });

    it('does not change the ads flags', () => {
      expect(META_AGENT_FLAG_CATALOG).toHaveLength(52);
      expect(META_AGENT_FLAG_CATALOG.filter((f) => f.name.includes('CONTENT'))).toEqual([]);
      const allContentOn = (key: string) => (CONTENT_SERVER.includes(key) || key === CONTENT_UI ? '1' : undefined);
      for (const flag of META_AGENT_FLAG_CATALOG) {
        expect(agentFlagEnabled(flag.name, allContentOn)).toBe(false);
        expect(contentFlagEnabled(flag.name, () => '1')).toBe(false);
      }
      for (const name of CONTENT_SERVER) expect(agentFlagEnabled(name, () => '1')).toBe(false);
      expect(killK0Engaged(allContentOn)).toBe(false);
      expect(gd3FlagNames()).toHaveLength(16);
    });

    it('reads content flags from the Nest module, default OFF', async () => {
      const name = 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED';
      const previous = process.env[name];
      delete process.env[name];
      try {
        const moduleRef = await Test.createTestingModule({ imports: [MetaAgentFlagsModule] }).compile();
        const flags = moduleRef.get(MetaAgentFlagsService);
        expect(flags.isContentEnabled(name)).toBe(false);
        process.env[name] = '1';
        expect(flags.isContentEnabled(name)).toBe(true);
        expect(flags.isEnabled(name)).toBe(false);
        process.env[name] = '0';
        expect(flags.isContentEnabled(name)).toBe(false);
      } finally {
        if (previous === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = previous;
        }
      }
    });
  });

  it('reads flags from the Nest module, default OFF', async () => {
    const name = 'PTT_META_AGENT_GATEWAY_ENABLED';
    const previous = process.env[name];
    delete process.env[name];
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [MetaAgentFlagsModule],
      }).compile();
      const flags = moduleRef.get(MetaAgentFlagsService);
      expect(flags.isEnabled(name)).toBe(false);
      process.env[name] = '1';
      expect(flags.isEnabled(name)).toBe(true);
      process.env[name] = '0';
      expect(flags.isEnabled(name)).toBe(false);
      expect(flags.isEnabled('PTT_META_ALERTS_ENABLED')).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    }
  });
});
