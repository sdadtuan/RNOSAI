import { Module, forwardRef } from '@nestjs/common';
import { LeadsFunnelModule } from '../leads-funnel/leads-funnel.module';
import { LeadsModule } from '../leads/leads.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { CrmStaffModule } from '../crm-staff/crm-staff.module';
import {
  StaffKpiViewGuard,
  StaffKpiWriteGuard,
} from './guards/staff-kpi.guard';
import { StaffKpiProgressGuard } from './guards/staff-kpi-progress.guard';
import { KpiController } from './kpi.controller';
import { KpiPgRepository } from './kpi-pg.repository';
import { KpiService } from './kpi.service';
import { StaffKpiController } from './staff-kpi.controller';
import { StaffKpiProgressController } from './staff-kpi-progress.controller';

@Module({
  imports: [
    StaffAuthModule,
    forwardRef(() => LeadsModule),
    forwardRef(() => LeadsFunnelModule),
    forwardRef(() => CrmStaffModule),
  ],
  controllers: [KpiController, StaffKpiController, StaffKpiProgressController],
  providers: [
    KpiService,
    KpiPgRepository,
    StaffKpiViewGuard,
    StaffKpiWriteGuard,
    StaffKpiProgressGuard,
  ],
  exports: [KpiService],
})
export class KpiModule {}
