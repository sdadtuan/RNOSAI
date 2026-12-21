import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { Gd3InternalClient } from './meta-gd3-forward';
import { MetaPrincipalService } from './meta-principal.service';
import { RecommendationsController } from './recommendations.controller';
import { RecommendationsService, recommendationsEnabled } from './recommendations.service';
import { StaffOnlyGuard } from './staff-only.guard';

@Module({
  imports: [StaffAuthModule],
  controllers: [RecommendationsController],
  providers: [RecommendationsService, MetaPrincipalService, StaffOnlyGuard, Gd3InternalClient],
})
export class RecommendationsModule {}

export function recommendationsImports(): Array<typeof RecommendationsModule> {
  return recommendationsEnabled() ? [RecommendationsModule] : [];
}
