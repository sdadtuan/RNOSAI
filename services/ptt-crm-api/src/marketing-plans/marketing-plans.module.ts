import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import {
  StaffMarketingPlansViewGuard,
  StaffMarketingPlansWriteGuard,
} from './guards/staff-marketing-plans.guard';
import { StaffContractCeoApproveGuard } from '../leads-funnel/guards/staff-contract-ceo-approve.guard';
import { MarketingPlansController } from './marketing-plans.controller';
import { MarketingPlansPgRepository } from './marketing-plans-pg.repository';
import { MarketingPlansService } from './marketing-plans.service';
import { MarketingPlanWorkspacePg } from './marketing-plan-workspace.pg';
import { MarketingPlanWorkspaceService } from './marketing-plan-workspace.service';
import { MarketingPlanCeoSlaWorker } from './marketing-plan-ceo-sla.worker';

@Module({
  imports: [StaffAuthModule],
  controllers: [MarketingPlansController],
  providers: [
    MarketingPlansService,
    MarketingPlansPgRepository,
    MarketingPlanWorkspacePg,
    MarketingPlanWorkspaceService,
    MarketingPlanCeoSlaWorker,
    StaffMarketingPlansViewGuard,
    StaffMarketingPlansWriteGuard,
    StaffContractCeoApproveGuard,
  ],
  exports: [
    MarketingPlansService,
    MarketingPlansPgRepository,
    MarketingPlanWorkspacePg,
    MarketingPlanWorkspaceService,
  ],
})
export class MarketingPlansModule {}
