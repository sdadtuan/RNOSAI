import { Module, forwardRef } from '@nestjs/common';
import { AgencyModule } from '../agency/agency.module';
import { PortalModule } from '../portal/portal.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MetaConsoleBase } from './meta-console.base';
import { anyC21Enabled } from './meta-insights.base';
import { MetaInsightsController, PortalAgentSummaryController } from './meta-insights.controllers';
import { MetaInsightsService } from './meta-insights.service';
import { MetaPrincipalService } from './meta-principal.service';
import { PortalAgentSummaryService } from './portal-agent-summary.service';
import { StaffOnlyGuard } from './staff-only.guard';

/** C21 pages and the portal summary. Loaded only when at least one C21 flag is on. */
@Module({
  imports: [StaffAuthModule, PortalModule, forwardRef(() => AgencyModule)],
  controllers: [MetaInsightsController, PortalAgentSummaryController],
  providers: [MetaConsoleBase, MetaPrincipalService, StaffOnlyGuard, MetaInsightsService, PortalAgentSummaryService],
})
export class MetaInsightsModule {}

export function metaInsightsImports(): Array<typeof MetaInsightsModule> {
  return anyC21Enabled() ? [MetaInsightsModule] : [];
}
