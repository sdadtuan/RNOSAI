import { forwardRef, Module } from '@nestjs/common';
import { AiIntelligenceConfigService } from '../ai-intelligence/ai-intelligence.config';
import { AiLlmClient } from '../ai-intelligence/ai-llm.client';
import { ContentMarketingModule } from '../content-marketing/content-marketing.module';
import { LeadsContractModule } from '../leads-contract/leads-contract.module';
import { LeadsFunnelModule } from '../leads-funnel/leads-funnel.module';
import { StaffContractCeoApproveGuard } from '../leads-funnel/guards/staff-contract-ceo-approve.guard';
import { MarketingPlansModule } from '../marketing-plans/marketing-plans.module';
import { ProposalsModule } from '../proposals/proposals.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { AiOrchestratorLlmClient } from './ai-orchestrator-llm.client';
import { AiOrchestratorController } from './ai-orchestrator.controller';
import { AiOrchestratorRepository } from './ai-orchestrator.repository';
import { AiOrchestratorService } from './ai-orchestrator.service';
import { AiImplTaskWorker } from './ai-impl-task.worker';
import { AiOrchestratorWorker } from './ai-orchestrator.worker';

/**
 * AI Agent quản lý — orchestrates existing modules (proposals, leads-contract, marketing-plans,
 * content-marketing) when a deal is closed. Does not re-implement any generation.
 */
@Module({
  imports: [
    StaffAuthModule,
    StaffNotificationsModule,
    ProposalsModule,
    LeadsContractModule,
    MarketingPlansModule,
    ContentMarketingModule,
    forwardRef(() => LeadsFunnelModule),
  ],
  controllers: [AiOrchestratorController],
  providers: [
    AiIntelligenceConfigService,
    AiLlmClient,
    AiOrchestratorLlmClient,
    AiOrchestratorRepository,
    AiOrchestratorService,
    AiOrchestratorWorker,
    AiImplTaskWorker,
    StaffContractCeoApproveGuard,
  ],
  exports: [AiOrchestratorService],
})
export class AiOrchestratorModule {}
