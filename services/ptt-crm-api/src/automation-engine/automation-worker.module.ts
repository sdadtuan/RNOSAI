import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module';
import { StaffNotificationsModule } from '../staff-notifications/staff-notifications.module';
import { AutomationEngineRepository } from './automation-engine.repository';
import { AutomationRunnerService } from './automation-runner.service';
import { AutomationWorkerLoop } from './automation-worker.loop';

/** Worker process only. The API module must not import this. */
@Module({
  imports: [ConfigModule, StaffNotificationsModule],
  providers: [AutomationEngineRepository, AutomationRunnerService, AutomationWorkerLoop],
})
export class AutomationWorkerModule {}
