import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { RecommendationsController } from './recommendations.controller';
import { RecommendationsService, recommendationsEnabled } from './recommendations.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [RecommendationsController],
  providers: [RecommendationsService],
})
export class RecommendationsModule {}

export function recommendationsImports(): Array<typeof RecommendationsModule> {
  return recommendationsEnabled() ? [RecommendationsModule] : [];
}
