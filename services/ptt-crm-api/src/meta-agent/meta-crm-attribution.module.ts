import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MetaCrmAttributionController } from './meta-crm-attribution.controller';
import { MetaCrmAttributionService } from './meta-crm-attribution.service';
import { MetaPrincipalService } from './meta-principal.service';
import { StaffOnlyGuard } from './staff-only.guard';

@Module({
  imports: [StaffAuthModule],
  controllers: [MetaCrmAttributionController],
  providers: [MetaCrmAttributionService, MetaPrincipalService, StaffOnlyGuard],
})
export class MetaCrmAttributionModule {}
