import { Injectable } from '@nestjs/common';
import { agentFlagEnabled, contentFlagEnabled } from './meta-agent-flags';

/** Minimal ConfigService-shaped reader. The API does not depend on @nestjs/config. */
export interface MetaAgentConfigReader {
  get(name: string): string | undefined;
}

@Injectable()
export class ProcessEnvMetaAgentConfig implements MetaAgentConfigReader {
  get(name: string): string | undefined {
    return process.env[name];
  }
}

@Injectable()
export class MetaAgentFlagsService {
  constructor(private readonly config: ProcessEnvMetaAgentConfig) {}

  isEnabled(name: string): boolean {
    return agentFlagEnabled(name, (flag) => this.config.get(flag));
  }

  isContentEnabled(name: string): boolean {
    return contentFlagEnabled(name, (flag) => this.config.get(flag));
  }
}
