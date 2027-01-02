import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffOnlyGuard } from '../meta-agent/staff-only.guard';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { FeatureFlagsController } from './feature-flags.controller';
import { LlmProvidersController } from './llm-providers.controller';
import { LlmProvidersService } from './llm-providers.service';
import { FeatureFlagsInterceptor } from './feature-flags.interceptor';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';
import { FeatureFlagsService } from './feature-flags.service';
import { SeoFlagsRuntimeModule } from '../seo-agent/seo-flags.runtime';
import { SeoFlagsController } from './seo-flags.controller';
import { SeoFlagsService } from './seo-flags.service';

@Module({
  imports: [StaffAuthModule, SeoFlagsRuntimeModule],
  controllers: [SeoFlagsController, FeatureFlagsController, LlmProvidersController],
  providers: [
    FeatureFlagsRuntimeService,
    FeatureFlagsService,
    SeoFlagsService,
    LlmProvidersService,
    FeatureFlagsInterceptor,
    MetaPrincipalService,
    StaffOnlyGuard,
    { provide: APP_INTERCEPTOR, useClass: FeatureFlagsInterceptor },
  ],
  exports: [FeatureFlagsRuntimeService],
})
export class FeatureFlagsModule {}
