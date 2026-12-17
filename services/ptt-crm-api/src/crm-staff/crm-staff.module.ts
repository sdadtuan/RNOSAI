import { Module, forwardRef } from '@nestjs/common';
import { KpiModule } from '../kpi/kpi.module';
import { LeadsModule } from '../leads/leads.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { CrmStaffController } from './crm-staff.controller';
import { CrmStaffPgRepository } from './crm-staff-pg.repository';
import { CrmStaffService } from './crm-staff.service';
import {
  StaffRosterViewGuard,
  StaffRosterWriteGuard,
} from './guards/staff-roster.guard';
import { StaffImplConfigWriteGuard } from './guards/staff-impl-config-write.guard';
import { StaffKpiViewGuard } from '../kpi/guards/staff-kpi.guard';
import { StaffWorkloadService } from './staff-workload.service';
import { StaffWorkloadViewGuard } from './guards/staff-workload.guard';

@Module({
  imports: [StaffAuthModule, forwardRef(() => KpiModule), forwardRef(() => LeadsModule)],
  controllers: [CrmStaffController],
  providers: [
    CrmStaffService,
    CrmStaffPgRepository,
    StaffRosterViewGuard,
    StaffRosterWriteGuard,
    StaffKpiViewGuard,
    StaffImplConfigWriteGuard,
    StaffWorkloadService,
    StaffWorkloadViewGuard,
  ],
  exports: [CrmStaffService, StaffWorkloadService],
})
export class CrmStaffModule {}
