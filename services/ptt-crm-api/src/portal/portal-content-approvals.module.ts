import { Module } from '@nestjs/common';
import { AgencyModule } from '../agency/agency.module';
import { contentApprovalEnabled } from '../meta-agent/content-approval/content-approval.rules';
import { PortalContentApprovalsController } from './portal-content-approvals.controller';
import { PortalModule } from './portal.module';

@Module({
  imports: [PortalModule, AgencyModule],
  controllers: [PortalContentApprovalsController],
})
export class PortalContentApprovalsModule {}

export function portalContentApprovalImports(): Array<typeof PortalContentApprovalsModule> {
  return contentApprovalEnabled() ? [PortalContentApprovalsModule] : [];
}
