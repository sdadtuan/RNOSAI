import { Module, forwardRef } from '@nestjs/common';
import { AgencyModule } from '../agency/agency.module';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { LeadsModule } from '../leads/leads.module';
import { LeadsFunnelModule } from '../leads-funnel/leads-funnel.module';
import { SopModule } from '../sop/sop.module';
import { B2bProjectsModule } from '../b2b-projects/b2b-projects.module';
import {
  AgencyContractsController,
  ContractsApprovalController,
  LeadsContractController,
} from './leads-contract.controller';
import { LeadsContractService } from './leads-contract.service';
import { LeadsContractPgRepository } from './leads-contract-pg.repository';
import { ImplPlanPgRepository } from './impl-plan-pg.repository';
import { ImplPlanService } from './impl-plan.service';
import { ImplProjectRrService } from './impl-project-rr.service';
import { ImplProjectRrWorker } from './impl-project-rr.worker';
import { ImplTaskPgRepository } from './impl-task-pg.repository';
import { ImplTaskService } from './impl-task.service';
import { ImplTaskController } from './impl-task.controller';
import { ImplTaskWorker } from './impl-task.worker';
import { ServiceDeliveryNestGuard } from './guards/service-delivery-nest.guard';
import { StaffContractCeoApproveGuard } from '../leads-funnel/guards/staff-contract-ceo-approve.guard';
import { CrmStaffModule } from '../crm-staff/crm-staff.module';

@Module({
  imports: [
    forwardRef(() => AgencyModule),
    forwardRef(() => CrmStaffModule),
    StaffAuthModule,
    StaffNotificationsModule,
    SopModule,
    B2bProjectsModule,
    forwardRef(() => LeadsModule),
    forwardRef(() => LeadsFunnelModule),
  ],
  controllers: [LeadsContractController, ContractsApprovalController, AgencyContractsController, ImplTaskController],
  providers: [
    LeadsContractService,
    LeadsContractPgRepository,
    ImplPlanPgRepository,
    ImplPlanService,
    ImplProjectRrService,
    ImplProjectRrWorker,
    ImplTaskPgRepository,
    ImplTaskService,
    ImplTaskWorker,
    ServiceDeliveryNestGuard,
    StaffContractCeoApproveGuard,
  ],
  exports: [LeadsContractService, LeadsContractPgRepository, ImplPlanService, ImplTaskService],
})
export class LeadsContractModule {}
