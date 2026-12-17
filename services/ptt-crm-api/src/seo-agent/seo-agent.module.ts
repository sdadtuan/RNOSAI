import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { StaffClientScopeModule } from '../staff-client-scope/staff-client-scope.module';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { StaffSeoSettingsGuard, StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoAgentController } from './seo-agent.controller';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoResultsRepository } from './seo-results.repository';
import { SeoAgentService } from './seo-agent.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoMonthlyReportService } from './seo-monthly-report.service';
import { SeoReportNarrativeService } from './seo-report-narrative.service';

@Module({
  imports: [StaffAuthModule, StaffClientScopeModule, StaffNotificationsModule],
  controllers: [SeoAgentController],
  providers: [
    SeoAgentRepository,
    SeoResultsRepository,
    SeoLinkRepository,
    AutomationEngineRepository,
    SeoAgentService,
    SeoMonthlyReportRepository,
    SeoReportNarrativeService,
    SeoMonthlyReportService,
    StaffSeoViewGuard,
    StaffSeoSettingsGuard,
    StaffAutomationApproverGuard,
  ],
  exports: [SeoAgentRepository, SeoAgentService, SeoLinkRepository],
})
export class SeoAgentModule {}
