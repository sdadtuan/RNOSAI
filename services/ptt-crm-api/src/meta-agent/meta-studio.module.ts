import { Module, forwardRef } from '@nestjs/common';
import { AgencyModule } from '../agency/agency.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { PortalModule } from '../portal/portal.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MetaPrincipalService } from './meta-principal.service';
import { MetaStudioController, PortalStudioController } from './meta-studio.controller';
import { MetaStudioService } from './meta-studio.service';
import { StaffOnlyGuard } from './staff-only.guard';

/** /api/v1/meta-studio/* for the GĐ1 screens and portal KB. Loaded only when PTT_META_AGENT_STUDIO_ROUTES_ENABLED is on. */
@Module({
  imports: [StaffAuthModule, PortalModule, FeatureFlagsModule, forwardRef(() => AgencyModule)],
  controllers: [PortalStudioController, MetaStudioController],
  providers: [MetaPrincipalService, StaffOnlyGuard, MetaStudioService],
})
export class MetaStudioModule {}

export function metaStudioImports(): Array<typeof MetaStudioModule> {
  return [MetaStudioModule];
}
