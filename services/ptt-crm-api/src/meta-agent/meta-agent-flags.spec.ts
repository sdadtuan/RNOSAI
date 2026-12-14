import { Test } from '@nestjs/testing';
import { META_AGENT_FLAG_CATALOG, agentFlagEnabled, isAgentFlagName } from './meta-agent-flags';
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
