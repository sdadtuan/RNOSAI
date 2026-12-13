import { Module } from '@nestjs/common';
import { AiIntelligenceModule } from '../ai-intelligence/ai-intelligence.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffClientScopeModule } from '../staff-client-scope/staff-client-scope.module';
import { AutomationWorkflowsController } from './automation-workflows.controller';
import { AutomationWorkflowsRepository } from './automation-workflows.repository';
import { AutomationWorkflowsService } from './automation-workflows.service';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import {
  StaffAutomationConfigureGuard,
  StaffAutomationSimulateGuard,
  StaffAutomationViewGuard,
} from './guards/staff-automation-workflows.guard';

@Module({
  imports: [StaffAuthModule, StaffClientScopeModule, AiIntelligenceModule],
  controllers: [AutomationWorkflowsController],
  providers: [
    AutomationWorkflowsRepository,
    AutomationWorkflowsService,
    StaffAutomationViewGuard,
    StaffAutomationConfigureGuard,
    StaffAutomationSimulateGuard,
    StaffAutomationApproverGuard,
  ],
  exports: [AutomationWorkflowsService, AutomationWorkflowsRepository],
})
export class AutomationWorkflowsModule {}
