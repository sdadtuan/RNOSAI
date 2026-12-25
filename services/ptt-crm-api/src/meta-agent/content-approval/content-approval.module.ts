import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentApprovalController } from './content-approval.controller';
import { contentApprovalEnabled } from './content-approval.rules';
import { ContentApprovalService } from './content-approval.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentApprovalController],
  providers: [ContentApprovalService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentApprovalModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentApprovalImports(): Array<typeof ContentApprovalModule> {
  return contentApprovalEnabled() ? [ContentApprovalModule] : [];
}
