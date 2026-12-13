import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { StaffClientScopeModule } from '../staff-client-scope/staff-client-scope.module';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { StaffSeoSettingsGuard, StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoAgentController } from './seo-agent.controller';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoAgentService } from './seo-agent.service';

@Module({
  imports: [StaffAuthModule, StaffClientScopeModule, StaffNotificationsModule],
  controllers: [SeoAgentController],
  providers: [
    SeoAgentRepository,
    SeoAgentService,
    StaffSeoViewGuard,
    StaffSeoSettingsGuard,
    StaffAutomationApproverGuard,
  ],
  exports: [SeoAgentRepository, SeoAgentService],
})
export class SeoAgentModule {}
