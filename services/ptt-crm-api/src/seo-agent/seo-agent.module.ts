import { SeoFlagsRuntimeModule } from './seo-flags.runtime';
import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { StaffClientScopeModule } from '../staff-client-scope/staff-client-scope.module';
import { AutomationEngineRepository } from '../automation-engine/automation-engine.repository';
import { StaffSeoSettingsGuard, StaffSeoViewGuard, StaffSeoWriteGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { StaffSeoApproverGuard, StaffSeoDecisionGuard } from './guards/staff-seo-approver.guard';
import { SeoAgentController } from './seo-agent.controller';
import { SeoAgentRepository } from './seo-agent.repository';
import { SeoLinkRepository } from './seo-link.repository';
import { SeoResultsRepository } from './seo-results.repository';
import { SeoAgentService } from './seo-agent.service';
import { SeoMonthlyReportRepository } from './seo-monthly-report.repository';
import { SeoMonthlyReportService } from './seo-monthly-report.service';
import { SeoReportNarrativeService } from './seo-report-narrative.service';
import { SeoReportInputsController } from './seo-report-inputs.controller';
import { SeoReportInputsRepository } from './seo-report-inputs.repository';
import { SeoReportInputsService } from './seo-report-inputs.service';
import { SeoGscIndexController } from './seo-gsc-index.controller';
import { SeoGscIndexRepository } from './seo-gsc-index.repository';
import { SeoGscIndexService } from './seo-gsc-index.service';
import { SeoGa4ReportController } from './seo-ga4-report.controller';
import { SeoGa4ReportRepository } from './seo-ga4-report.repository';
import { SeoGa4ReportService } from './seo-ga4-report.service';
import { SeoContentAuditController } from './seo-content-audit.controller';
import { SeoContentAuditRepository } from './seo-content-audit.repository';
import { SeoContentAuditService } from './seo-content-audit.service';
import { SeoCompetitorProfilesController } from './seo-competitor-profiles.controller';
import { SeoCompetitorProfilesRepository } from './seo-competitor-profiles.repository';
import { SeoCompetitorProfilesService } from './seo-competitor-profiles.service';
import { SeoBacklinksController } from './seo-backlinks.controller';
import { SeoBacklinksRepository } from './seo-backlinks.repository';
import { SeoBacklinksService } from './seo-backlinks.service';
import { SeoCompetitorMetricsController } from './seo-competitor-metrics.controller';
import { SeoCompetitorMetricsRepository } from './seo-competitor-metrics.repository';
import { SeoCompetitorMetricsService } from './seo-competitor-metrics.service';
import { SeoKeywordMappingController } from './seo-keyword-mapping.controller';
import { SeoKeywordMappingRepository } from './seo-keyword-mapping.repository';
import { SeoKeywordMappingService } from './seo-keyword-mapping.service';
import { SeoTrendsController } from './seo-trends.controller';
import { SeoTrendsService } from './seo-trends.service';
import { SeoRankDepthController } from './seo-rank-depth.controller';
import { SeoRankDepthService } from './seo-rank-depth.service';
import { SeoGscAiController } from './seo-gsc-ai.controller';
import { SeoGscAiService } from './seo-gsc-ai.service';
import { SeoAiOverviewController } from './seo-ai-overview.controller';
import { SeoAiOverviewService } from './seo-ai-overview.service';
import { SeoAiVisibilityController } from './seo-ai-visibility.controller';
import { SeoAiVisibilityService } from './seo-ai-visibility.service';
import { SeoReportFullController } from './seo-report-full.controller';
import { SeoReportFullRepository } from './seo-report-full.repository';
import { SeoReportFullService } from './seo-report-full.service';
import { SeoReportFullScheduleController } from './seo-report-full.schedule.controller';
import { SeoCronSecretGuard } from '../seo-cron/seo-cron-secret.guard';

@Module({
  imports: [SeoFlagsRuntimeModule, StaffAuthModule, StaffClientScopeModule, StaffNotificationsModule],
  // Static report routes must register before SeoAgentController `reports/:id`,
  // otherwise Nest treats "indexing", "ga4", and the other source screens as a report id.
  controllers: [SeoReportInputsController, SeoGscIndexController, SeoGa4ReportController, SeoContentAuditController, SeoCompetitorProfilesController, SeoBacklinksController, SeoCompetitorMetricsController, SeoKeywordMappingController, SeoTrendsController, SeoRankDepthController, SeoGscAiController, SeoAiOverviewController, SeoAiVisibilityController, SeoReportFullController, SeoReportFullScheduleController, SeoAgentController],
  providers: [
    SeoAgentRepository,
    SeoResultsRepository,
    SeoLinkRepository,
    AutomationEngineRepository,
    SeoAgentService,
    SeoMonthlyReportRepository,
    SeoReportNarrativeService,
    SeoMonthlyReportService,
    SeoReportInputsRepository,
    SeoReportInputsService,
    SeoGscIndexRepository,
    SeoGscIndexService,
    SeoGa4ReportRepository,
    SeoGa4ReportService,
    SeoContentAuditRepository,
    SeoContentAuditService,
    SeoCompetitorProfilesRepository,
    SeoCompetitorProfilesService,
    SeoBacklinksRepository,
    SeoBacklinksService,
    SeoCompetitorMetricsRepository,
    SeoCompetitorMetricsService,
    SeoKeywordMappingRepository,
    SeoKeywordMappingService,
    SeoTrendsService,
    SeoRankDepthService,
    SeoGscAiService,
    SeoAiOverviewService,
    SeoAiVisibilityService,
    SeoReportFullRepository,
    SeoReportFullService,
    SeoCronSecretGuard,
    StaffSeoViewGuard,
    StaffSeoWriteGuard,
    StaffSeoSettingsGuard,
    StaffSeoApproverGuard,
    StaffSeoDecisionGuard,
  ],
  exports: [SeoAgentRepository, SeoAgentService, SeoLinkRepository],
})
export class SeoAgentModule {}
