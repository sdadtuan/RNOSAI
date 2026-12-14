import { forwardRef, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AiScoreAsyncModule } from '../ai-intelligence/ai-score-async.module';
import { AiIntelligenceModule } from '../ai-intelligence/ai-intelligence.module';
import { LeadMeetingPrepAsyncModule } from '../lead-meeting-prep/lead-meeting-prep-async.module';
import { CrmConfigModule } from '../crm-config/crm-config.module';
import { LeadSlaSettingsModule } from '../lead-sla-settings/lead-sla-settings.module';
import { CatalogModule } from '../catalog/catalog.module';
import { CustomerTimelineModule } from '../customer-timeline/customer-timeline.module';
import { EventsModule } from '../events/events.module';
import { LeadsFunnelModule } from '../leads-funnel/leads-funnel.module';
import { MetaTrackingModule } from '../meta-tracking/meta-tracking.module';
import { PerformanceModule } from '../performance/performance.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffPermissionsModule } from '../staff-permissions/staff-permissions.module';
import { StaffClientScopeModule } from '../staff-client-scope/staff-client-scope.module';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { B2bProjectsModule } from '../b2b-projects/b2b-projects.module';
import { LeadsIoService } from './leads-io.service';
import { LeadAttributionService } from './lead-attribution.service';
import { LeadsController } from './leads.controller';
import { LeadsRepository } from './leads.repository';
import { LeadsService } from './leads.service';
import { LeadsWriteService } from './leads-write.service';
import { PgLeadsRepository } from './pg-leads.repository';
import { PgLeadsWriteRepository } from './pg-leads-write.repository';
import { StaffLeadsWriteGuard } from './guards/staff-leads-write.guard';
import { StaffLeadsViewGuard } from './guards/staff-leads-view.guard';
import { WriteEnabledGuard } from './guards/write-enabled.guard';
import { LockedLeadGuard } from './guards/locked-lead.guard';
import { LeadAutoAssignService } from './ingest/lead-auto-assign.service';
import { LeadCreateEnrichmentService } from './ingest/lead-create-enrichment.service';
import { LeadDedupRepository } from './ingest/lead-dedup.repository';
import { LeadIngestRulesRepository } from './ingest/lead-ingest-rules.repository';
import { LeadStatusGateService } from './lead-status-gate.service';
import { LeadSlaCareService } from './lead-sla-care.service';
import { ChotClosedLoopService } from './chot-closed-loop.service';
import { CopilotContextService } from './copilot-context.service';
import { SlaAutoTaskService } from './sla-auto-task.service';
import { LeadPatchFinalizeService } from './lead-patch-finalize.service';
import { CrmLeadsLegacyModule } from '../crm-leads-legacy/crm-leads-legacy.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { AutomationEngineModule } from '../automation-engine/automation-engine.module';

@Module({
  imports: [
    EventsModule,
    AiScoreAsyncModule,
    forwardRef(() => AiIntelligenceModule),
    LeadMeetingPrepAsyncModule,
    StaffAuthModule,
    StaffPermissionsModule,
    StaffClientScopeModule,
    CrmConfigModule,
    LeadSlaSettingsModule,
    CatalogModule,
    forwardRef(() => CrmLeadsLegacyModule),
    forwardRef(() => CustomerTimelineModule),
    MetaTrackingModule,
    forwardRef(() => PerformanceModule),
    forwardRef(() => LeadsFunnelModule),
    AdminAuditModule,
    B2bProjectsModule,
    StaffNotificationsModule,
    AutomationEngineModule,
  ],
  controllers: [LeadsController],
  providers: [
    LeadsService,
    LeadsWriteService,
    LeadsIoService,
    LeadAttributionService,
    LeadsRepository,
    PgLeadsRepository,
    PgLeadsWriteRepository,
    LeadDedupRepository,
    LeadIngestRulesRepository,
    LeadAutoAssignService,
    LeadCreateEnrichmentService,
    LeadStatusGateService,
    LeadSlaCareService,
    ChotClosedLoopService,
    LeadPatchFinalizeService,
    CopilotContextService,
    SlaAutoTaskService,
    WriteEnabledGuard,
    StaffLeadsWriteGuard,
    StaffLeadsViewGuard,
    { provide: APP_GUARD, useClass: LockedLeadGuard },
  ],
  exports: [
    LeadsRepository,
    LeadsWriteService,
    LeadAttributionService,
    LeadIngestRulesRepository,
    StaffLeadsViewGuard,
    StaffLeadsWriteGuard,
    LeadSlaCareService,
    ChotClosedLoopService,
    LeadPatchFinalizeService,
    CopilotContextService,
    SlaAutoTaskService,
    PgLeadsWriteRepository,
  ],
})
export class LeadsModule {}
