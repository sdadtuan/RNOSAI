import { Module } from '@nestjs/common';
import { PortalModule } from '../portal/portal.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MetaCrmKpiController, PortalCrmKpiController } from './meta-crm-kpi.controller';
import { MetaCrmKpiService } from './meta-crm-kpi.service';
import { MetaPrincipalService } from './meta-principal.service';
import { StaffOnlyGuard } from './staff-only.guard';

@Module({
  imports: [StaffAuthModule, PortalModule],
  controllers: [MetaCrmKpiController, PortalCrmKpiController],
  providers: [MetaCrmKpiService, MetaPrincipalService, StaffOnlyGuard],
})
export class MetaCrmKpiModule {}
