import { Module, OnModuleInit, Logger } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MarketingPlansModule } from '../marketing-plans/marketing-plans.module';
import { StaffMarketingPlansViewGuard } from '../marketing-plans/guards/staff-marketing-plans.guard';
import { MarketingExecutionController } from './marketing-execution.controller';
import { MarketingExecutionPg } from './marketing-execution.pg';
import { MarketingExecutionService } from './marketing-execution.service';

@Module({
  imports: [StaffAuthModule, MarketingPlansModule],
  controllers: [MarketingExecutionController],
  providers: [MarketingExecutionPg, MarketingExecutionService, StaffMarketingPlansViewGuard],
  exports: [MarketingExecutionService, MarketingExecutionPg],
})
export class MarketingExecutionModule implements OnModuleInit {
  private readonly log = new Logger('MarketingExecution');
  constructor(private readonly pg: MarketingExecutionPg) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.pg.ensureSchema();
    } catch (err) {
      this.log.warn(`ensureSchema failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
