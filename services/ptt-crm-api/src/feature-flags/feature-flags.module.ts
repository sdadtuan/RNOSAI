import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffOnlyGuard } from '../meta-agent/staff-only.guard';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { FeatureFlagsController } from './feature-flags.controller';
import { FeatureFlagsInterceptor } from './feature-flags.interceptor';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';
import { FeatureFlagsService } from './feature-flags.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [FeatureFlagsController],
  providers: [
    FeatureFlagsRuntimeService,
    FeatureFlagsService,
    FeatureFlagsInterceptor,
    MetaPrincipalService,
    StaffOnlyGuard,
    { provide: APP_INTERCEPTOR, useClass: FeatureFlagsInterceptor },
  ],
  exports: [FeatureFlagsRuntimeService],
})
export class FeatureFlagsModule {}
