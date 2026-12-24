import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentComplianceController } from './content-compliance.controller';
import { contentComplianceEnabled } from './content-compliance.rules';
import { ContentComplianceService } from './content-compliance.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentComplianceController],
  providers: [ContentComplianceService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentComplianceModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentComplianceImports(): Array<typeof ContentComplianceModule> {
  return contentComplianceEnabled() ? [ContentComplianceModule] : [];
}
