import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffClientScopeModule } from '../staff-client-scope/staff-client-scope.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import {
  StaffAutomationConfigureGuard,
  StaffAutomationViewGuard,
} from '../automation-workflows/guards/staff-automation-workflows.guard';
import { SeoAgentModule } from '../seo-agent/seo-agent.module';
import { AutomationEngineController } from './automation-engine.controller';
import { AutomationEngineRepository } from './automation-engine.repository';
import { AutomationEventBus } from './automation-event-bus';
import { AutomationEventDispatcher } from './automation-event-dispatcher';
import { AutomationTriggerService } from './automation-trigger.service';
import { StaffAutomationApproverGuard } from './guards/staff-automation-approver.guard';
import { StaffAutomationBudgetReaderGuard } from './guards/staff-automation-budget.guard';

@Module({
  imports: [
    StaffAuthModule,
    StaffClientScopeModule,
    StaffNotificationsModule,
    AdminAuditModule,
    SeoAgentModule,
  ],
  controllers: [AutomationEngineController],
  providers: [
    AutomationEngineRepository,
    AutomationEventBus,
    AutomationEventDispatcher,
    AutomationTriggerService,
    StaffAutomationViewGuard,
    StaffAutomationConfigureGuard,
    StaffAutomationApproverGuard,
    StaffAutomationBudgetReaderGuard,
  ],
  exports: [AutomationEventBus],
})
export class AutomationEngineModule {}
