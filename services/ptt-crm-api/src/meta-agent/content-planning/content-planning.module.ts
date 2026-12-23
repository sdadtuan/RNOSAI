import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentPlanningController } from './content-planning.controller';
import { contentPlanningEnabled } from './content-planning.rules';
import { ContentPlanningService } from './content-planning.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentPlanningController],
  providers: [ContentPlanningService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentPlanningModule {}

/** Flag off at boot: the module is not loaded, so every content route is a plain 404. Read at process start. */
export function contentPlanningImports(): Array<typeof ContentPlanningModule> {
  return contentPlanningEnabled() ? [ContentPlanningModule] : [];
}
