import { Module, forwardRef } from '@nestjs/common';
import { AgencyModule } from '../agency/agency.module';
import { PortalModule } from '../portal/portal.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { anyGd3RouteEnabled } from './meta-gd3-routes';
import {
  Gd3AutonomyController,
  Gd3CrController,
  Gd3DraftController,
  Gd3GrowthController,
  Gd3PortalController,
  Gd3RiskController,
} from './meta-gd3.controllers';
import { MetaGd3Service } from './meta-gd3.service';
import { MetaPrincipalService } from './meta-principal.service';
import { StaffOnlyGuard } from './staff-only.guard';

/** GĐ3 D13 routes (CR, policy / autonomy, kill switch / breakers / audit / tokens, portal changes). Loaded only when a GĐ3 flag is on. */
@Module({
  imports: [StaffAuthModule, PortalModule, forwardRef(() => AgencyModule)],
  controllers: [Gd3CrController, Gd3AutonomyController, Gd3RiskController, Gd3DraftController, Gd3GrowthController,
    Gd3PortalController],
  providers: [MetaPrincipalService, StaffOnlyGuard, MetaGd3Service],
})
export class MetaGd3Module {}

export function metaGd3Imports(): Array<typeof MetaGd3Module> {
  return anyGd3RouteEnabled() ? [MetaGd3Module] : [];
}
