import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentSafetyController } from './content-safety.controller';
import { contentSafetyEnabled } from './content-safety.rules';
import { ContentSafetyService } from './content-safety.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentSafetyController],
  providers: [ContentSafetyService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentSafetyModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentSafetyImports(): Array<typeof ContentSafetyModule> {
  return contentSafetyEnabled() ? [ContentSafetyModule] : [];
}
