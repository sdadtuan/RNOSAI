import { Module } from '@nestjs/common';
import { AgencyModule } from '../agency/agency.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { PortalContentApprovalsController } from './portal-content-approvals.controller';
import { PortalFeatureFlagsController } from './portal-feature-flags.controller';
import { PortalModule } from './portal.module';

@Module({
  imports: [PortalModule, AgencyModule, FeatureFlagsModule],
  controllers: [PortalContentApprovalsController, PortalFeatureFlagsController],
})
export class PortalContentApprovalsModule {}

/** Always loaded. Request-time flag checks still return 404 when the content approval flag is off. */
export function portalContentApprovalImports(): Array<typeof PortalContentApprovalsModule> {
  return [PortalContentApprovalsModule];
}
