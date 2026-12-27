import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentInsightsController } from './content-insights.controller';
import { contentInsightsEnabled } from './content-insights.rules';
import { ContentInsightsService } from './content-insights.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentInsightsController],
  providers: [ContentInsightsService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentInsightsModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentInsightsImports(): Array<typeof ContentInsightsModule> {
  return contentInsightsEnabled() ? [ContentInsightsModule] : [];
}
