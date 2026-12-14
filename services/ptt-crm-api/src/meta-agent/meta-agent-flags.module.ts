import { Module } from '@nestjs/common';
import { MetaAgentFlagsService, ProcessEnvMetaAgentConfig } from './meta-agent-flags.service';

/**
 * Flag reader for the Meta Ads AI Agent.
 * Not imported by AppModule in B0, so application startup is unchanged.
 */
@Module({
  providers: [ProcessEnvMetaAgentConfig, MetaAgentFlagsService],
  exports: [MetaAgentFlagsService],
})
export class MetaAgentFlagsModule {}
