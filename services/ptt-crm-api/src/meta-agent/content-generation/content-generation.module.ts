import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentGenerationController } from './content-generation.controller';
import { contentGenerationModuleEnabled } from './content-generation.rules';
import { ContentGenerationService } from './content-generation.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentGenerationController],
  providers: [ContentGenerationService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentGenerationModule {}

/** Neither flag on at boot: the module is not loaded, so the routes are a plain 404. */
export function contentGenerationImports(): Array<typeof ContentGenerationModule> {
  return contentGenerationModuleEnabled() ? [ContentGenerationModule] : [];
}
