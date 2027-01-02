import { SeoFlagsRuntimeModule } from '../seo-agent/seo-flags.runtime';
import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { SeoAgentNodeRunner } from '../seo-agent/seo-agent-node.runner';
import { SeoAgentRepository } from '../seo-agent/seo-agent.repository';
import { SeoAgentService } from '../seo-agent/seo-agent.service';
import { SeoLinkRepository } from '../seo-agent/seo-link.repository';
import { SeoResultsRepository } from '../seo-agent/seo-results.repository';
import { SeoBacklinksRepository } from '../seo-agent/seo-backlinks.repository';
import { SeoBacklinksService } from '../seo-agent/seo-backlinks.service';
import { SeoCompetitorProfilesRepository } from '../seo-agent/seo-competitor-profiles.repository';
import { SeoReportInputsRepository } from '../seo-agent/seo-report-inputs.repository';
import { SeoMonthlyReportRepository } from '../seo-agent/seo-monthly-report.repository';
import { SeoCompetitorMetricsRepository } from '../seo-agent/seo-competitor-metrics.repository';
import { SeoCompetitorMetricsService } from '../seo-agent/seo-competitor-metrics.service';
import { SeoTrendsService } from '../seo-agent/seo-trends.service';
import { SeoGscAiService } from '../seo-agent/seo-gsc-ai.service';
import { SeoAiOverviewService } from '../seo-agent/seo-ai-overview.service';
import { AutomationEngineRepository } from './automation-engine.repository';
import { AutomationRunnerService } from './automation-runner.service';
import { AutomationWorkerLoop } from './automation-worker.loop';
import { SEO_NODE_EXECUTOR } from './seo-node.port';

/** Worker process only. The API module must not import this. */
@Module({
  imports: [ConfigModule, SeoFlagsRuntimeModule, StaffNotificationsModule],
  providers: [
    AutomationEngineRepository,
    SeoAgentRepository,
    SeoAgentService,
    SeoResultsRepository,
    SeoLinkRepository,
    SeoCompetitorProfilesRepository,
    SeoReportInputsRepository,
    SeoMonthlyReportRepository,
    SeoBacklinksRepository,
    SeoBacklinksService,
    SeoCompetitorMetricsRepository,
    SeoCompetitorMetricsService,
    SeoTrendsService,
    SeoGscAiService,
    SeoAiOverviewService,
    SeoAgentNodeRunner,
    { provide: SEO_NODE_EXECUTOR, useExisting: SeoAgentNodeRunner },
    AutomationRunnerService,
    AutomationWorkerLoop,
  ],
})
export class AutomationWorkerModule {}
